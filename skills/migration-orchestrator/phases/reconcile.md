# Phase: reconcile + client-notes

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### reconcile
**First: is the target already a scaffolded storefront?** When `scout` classified
the repo the user pointed at as `faststore-v4` or `tanstack-deco` (i.e. it is
already a TARGET, not a source — `@faststore/cli` in `package.json`, or a
populated `src/components/index.tsx`), then the SOURCE is the legacy live site,
not this repo. Enter **reconcile-only mode**: set `target.dir`/`target.repo` to
this existing repo and **skip `repo-setup` + `template-bootstrap` entirely**
(re-scaffolding would clobber real work). Go reconcile → workflows (verify only)
→ porting (pending rows only) → build-green → … as usual. A mature target most
often has NO pending real work — the value is the `parity → triage → fix` loop,
not porting. Say so to the user.

1. If `source.repo` exists: run
   `parity migrate --source <dir> --source-kind <source.kind> --url <prodUrl> --download-component-assets`
   via `runner` to get `migration-plan.json`. Passing `--source-kind` stops a found
   repo from being silently re-sniffed back to `live-only` on a detection miss.
   `--download-component-assets` keeps a local copy of every component image, so
   a component prod drops later (`vanished`) can still be rebuilt (~10 s per page).
2. **Only when `source.confirmed === "live-only"`**: run
   `parity migrate --url <prodUrl> --download-component-assets`.
   If `confirmed` is anything else — `null` included — the source gate never ran: go
   back to `discovery` and climb the ladder. Never reach for `--url` alone just
   because `source.repo` happens to be null. A capture-only plan costs the run every
   real class string the source repo was holding.
3. `parity migrate` writes `migration-plan.json` (all rows `status: "pending"`)
   under its `--out` dir (`./parity-migrate/<host>/`). Once `target.dir` exists,
   bring it to the canonical `<target.dir>/.parity/migration-plan.json` with
   **`parity plan merge <out dir> --dir <target.dir>/.parity`** — never `cp`. A
   copy reverts every recorded decision (ported / `as-is` / `upgrade` / verified),
   and since the plan is committed, that revert lands as a diff nobody wrote.
   **HARD GATE — verify the file exists at that path before going further**
   (`ls <target.dir>/.parity/migration-plan.json` via `runner`). The plan is the
   spine of the whole run: it is the ONLY record of what exists vs what is
   missing. With no plan, `triage` has nothing to compare against, silently
   reports zero missing components, and the run degenerates into a CSS/perf lint
   pass — burning fixer cycles on polish while the actual gap (unbuilt
   components, unpublished pages) goes unreported. If the copy failed, fix it
   here; never advance to `porting`/`triage` without it.
4. If target already has work done (read `src/components/index.tsx`), mark each
   matching component done: `parity plan set-status <name> done --dir <target.dir>/.parity`.
   **Match by CONCEPT, not just string.** A live-only plan names components from
   the DOM (`product-hero`, `navigation-mega-menu`, `product-slider`), which
   rarely string-match the target's clean section names (`HeroSwiper`, `Navbar`,
   `ProductGallery`). `parity plan set-status`'s case/separator-insensitive match
   catches `product-shelf`↔`ProductShelf` but NOT `product-hero`↔`HeroSwiper`.
   So read the target's sections and map each plan row to its semantic equivalent
   yourself before flipping status — otherwise a mature target reads as ~2 done /
   25 pending and you dispatch porters to re-do finished work. A concept match must
   also agree on **role and scope** — a page-level `product-summary` block is not a
   shelf's `ProductSummary` card — so when two candidates fit, prefer leaving the row
   `pending` over marking the wrong one done. Rows with no target
   equivalent stay `pending`; rows that are pure DOM plumbing → `skipped`.
5. **Classify each page.** For every `pages[]` row, decide readiness and record
   it: `parity plan set-page-status <path> <pending|code|done|skipped> --dir
   <target.dir>/.parity`.
   - `pending` — no route/sections for it yet.
   - `code` — route + sections exist in the repo but the CMS has no published
     content, so it renders empty. **On FastStore this is the most common real
     state and the usual blocker** — code-complete is not page-complete.
   - `done` — code AND content live.
   Evidence: routes/templates in the repo for code; the CMS/CP entries (or a
   fetch of the candidate page) for content. When you cannot verify content
   access, mark `code` and say so — never guess `done`.
6. **Backlog import is stage-gated.** If the target has a backlog file
   (`docs/todo-radar.md`), read it — but import ONLY items matching the current
   `stage` (below), and always skip items already open as issues (same title).
   A mature target's backlog is mostly polish (bundle size, Lighthouse, CLS,
   analytics/GTM, color-contrast). Importing all of it during the `components`
   stage floods the queue with work you explicitly deferred and starves the
   actual gap. Items that do not match the stage stay in the file — do not
   import them "for later".
7. **Report the inventory before doing any work.** Run BOTH via `runner` and put the
   result in `.parity/rounds/0.md` (a few lines, not a paste):
   - `parity plan status --dir <target.dir>/.parity` — components settled (no work
     needed) vs remaining, pages done vs awaiting CMS content.
   - `parity plan board --dir <target.dir>/.parity` — the same migration as a
     per-page kanban: each sampled page in a lane (`triage`/`backlog`/`building`/
     `review`/`done`) with what blocks it, plus `shell` (globals, which block every
     page) and `no page` (components no sampled page uses).

   This is the answer to "what's left?" — surface it. The stage is already in the
   run contract (`[ask:contract]`: it was shown with its default in `discovery`, so no
   second question; if the inventory contradicts it, e.g. every page is already closed,
   `[ask:judgement]` take the conservative reading — stay in the contracted stage — and
   say so in the round file). The board is also how you pick what to work on:
   **the next page is the one furthest along that is not `done`** (`building`
   before `backlog`), because finishing a page beats starting three.

   Add `--board studio` when `state.board.destination` is `studio` (see
   `discovery`) to mirror the cards into the client's task board, with
   `--repo <owner/name>` so each card knows where the work lives. It is reporting
   only: if the Studio is unset or unreachable the command still prints the
   terminal board and exits 0 — never treat a board failure as a migration
   failure, and never retry it in a loop.

   **Mirror the fixes the client would recognise**, so they see work landing
   without reading GitHub. Build a `--fixes` JSON file from the issues you have
   labelled `client-visible` (`gh issue list --label client-visible --json
   title,body,state,url`), mapping each to `{title, body, prUrl, state}` —
   `closed` renders as `done` on their board. Do NOT mirror lint, bundle, or infra
   findings: they mean nothing to a client and bury the board that is supposed to
   show progress.
8. `pendingComponents` = plan rows still `pending`/`partial`.

### client-notes  *(whenever the board destination is `studio`)*
The board is not a one-way report. The client comments on a page's card — *"this
product card should match the Brazil site, not Ecuador"* — and that has to enter
the flow instead of dying on a card nobody reads back.

In the hub, the `client-notes` phase is a step in code (`packages/parity/src/hub/client-notes.ts`): it reads the
notes, parks one judgement question per new note, and posts nothing on the card. The steps below are the plugin's.

Run at the START of each page cycle, via `runner`:
`parity plan notes --dir <target.dir>/.parity --json`

Each note is a **proposal**, never an instruction to apply:

1. Read the note and say which plan change it implies. The usual one is a
   component that should be compared against a DIFFERENT site — that is exactly
   what `upgrade` + a reference exist for:
   `parity plan set-reference <name> --url <that site> --note "<client's words>"`
   then `parity plan set-status <name> upgrade`.
2. **Park it, do not apply it.** `[ask:judgement]` `as-is` and `upgrade` mean "stop
   opening work for this", and the rule above stands: only the user gets to say that.
   A client comment raises the question; it does not answer it — and a delegation in
   the run contract covers the agent's own judgement calls, not a third party's
   request. Park the question (`kind: judgement`, `applied`: "kept measuring against
   prod", `blocks`: the component's `upgrade`), keep the row as it is, and go on.
3. After applying, confirm on the card so the client sees their note became a
   decision:
   `parity plan notes --page <path> --post "referência apontada para <site> — <what changed>"`
   Our comments are prefixed, so they never come back as fresh input next cycle.
4. A note you cannot act on (a question, a design opinion) → `[ask:judgement]` park it
   for the user and acknowledge it on the card with `--post`. Never leave a note silently unread; the
   client is watching that card to know they were heard.
