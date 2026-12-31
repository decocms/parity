# Phase: content

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

## Why this is a phase and not a footnote

`code` is the most common real end state of a migration, and it is not done. The
route exists, the sections are registered, the build is green — and the page
renders empty, because the content lives in the target's CMS and nobody typed
it. On FastStore that is the usual blocker, and it used to be the point where an
otherwise automated migration handed a human a list of pages and a login.

The content is not missing. It is in the source: a deco repo's decofiles carry
the section order AND the prop values the merchant typed, and
`source-project.json` records which sections each published page composes. The
work is a translation, not data entry.

## When it runs

After `build-green`, before the page is closed. Per page, inside the page loop —
not as one bulk import at the end. A page whose content is live can be shown to
someone; a hundred pages of half-migrated content cannot.

Skip it entirely when the intake says `scope.cmsContent: false` (the user opted out; say so in one
line), or when the target renders standalone from props and has no
separate CMS to fill (`tanstack-deco` with content in the repo). Say so in one
line rather than silently skipping.

In the hub, the run loop does this phase in code (`packages/parity/src/hub/content.ts`): the same order, one
`cms-writer` per page, with the prompt in `packages/parity/skills/dispatch/SKILL.md` (part `content`). There, a write
needs `cms-write` in `autonomy.authorized` or the owner's `write` to the one question it parks.

## The loop, per page

1. **Find the source content.** From `source-project.json`, the page's
   `sections[]` gives the section order and each section's prop keys; the
   decofile named in `pages[].file` has the values. Without a source repo there
   is no content to migrate and this phase has nothing to do — say that, and
   leave the page `code`.

2. **Map source sections to target entries.** The ported component's schema was
   translated from the source `Props` (see the porter's precedence), so the
   fields correspond. Where they do not — a field that was split, renamed, or
   dropped as `as-is` — that is a decision, so **state the mapping** `[ask:judgement]`
   before writing: put it in the round file; `delegated` → the conservative mapping
   (keep the field, map it to the nearest equivalent, never drop it) is written and
   logged as a delegated decision; `owner` → park it and do not write that entry.
   A silently dropped content field is invisible until the
   client opens the page.

   Before the first write of the migration, have `runner` take a snapshot:
   `parity cms export --branch main`, and record the directory it prints as
   `cms.snapshot`. It is the only record of what the client's entries said
   before we touched them, and every file in it is a `restore` input. Skip it
   on a resume that already has one.

3. **Write one entry per dispatch.** Dispatch `cms-writer` with the content type
   + entry id (or slug), the branch id, and the change. It returns
   `{ok, entry, commit, signal, blocked}`. **You do not run `parity cms`
   yourself** — that is the agent's job, and keeping it there is what stops a
   half-written entry from being invisible in your context.

4. **Verify the page renders it.** `parity cms push` reads the entry back after
   the commit and reports whether the sections actually rendered, so the
   `cms-writer`'s reply already carries that answer — read it before doing the
   work again. What it cannot tell you is whether the page LOOKS right, which is
   what the two commands below are for.

   Run `parity plan page <path> --cand <url>` and a `parity section --box-tree`
   on the page root. Content that was written but does not render is the same as
   content that was never written, and the CMS reporting success is not the same
   as the page showing it.

5. **Then close the page.** `parity plan set-page-status <path> done` — `done`
   means code AND content. Leave it `code` when content could not be written,
   with the reason.

## Two things you own, because they are decisions and not execution

- **The branch.** Pick one working branch for the migration and pass its **id**
  to every call. If there is none yet, have `runner` create it —
  `parity cms branch create "<site> migration" --yes` prints the id — and
  record it with `parity state merge cms --json '{"branchId":"<id>"}'` so a resume reuses
  it. Never `main` (`[ask:hard-stop]`: publishing to production is parked as
  `publish-cms-production`, never done and never asked inline): promoting content to the live site is a human
  action in the Admin, where whoever owns the content reviews the diff. A
  migration that publishes content itself has taken a decision that was not
  offered to it.

- **`blocked` replies.** The common one is authentication: the first
  `parity cms login` opens a browser for SSO no agent can complete. After it,
  sessions renew themselves, so a login block mid-migration means the renewal
  failed — not just that a day passed. When `blocked` names a login state, `[ask:hard-stop]` (credential) **park the command
  in the message** for the human to run, leave the page `code`, and go on with other pages.
  Do not retry it, and do not accept
  "I edited it in the Admin instead" — that is precisely the manual work this
  removes, and accepting it once means the next hundred pages are manual too.

## What not to do

- **Do not invent content.** A placeholder that reads plausibly is worse than an
  empty field: the empty field gets filled, the plausible one ships. If the
  source has no value for a field, leave it empty and say which page and field.
- **Do not bulk-write across pages** to "save round trips". One entry per
  dispatch keeps a failure attributable, and content failures are quiet.
- **Do not migrate content for a component still `pending`.** The schema it
  would be written against does not exist yet.

Needs a `parity cms login <account>` (a human completes the SSO), or
`VTEX_CMS_ACCOUNT` + `VTEX_CMS_STORE`. Reference: `parity cms --help`, or the `@decocms/vtex-cms` README on npm.
