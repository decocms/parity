# FastStore v4: Content Platform content

Load when a migrated page renders with no sections, when the Admin editor shows
an error for an entry you wrote, when images in migrated content start returning
403, or before writing any content to a new account.

## Which path

On FastStore v4 today the **Headless CMS is legacy** (`faststore cms-sync`, only
for legacy flows). The current flow is the **Content Platform** (CP): upload the
component and page schemas with `vtex content ...` (repos often wrap it as
`yarn cms:content`, generate plus upload). Without the schema uploaded, the Admin
cannot see a component. Check `package.json` scripts and the README before
assuming: `cms:content` / `vtex content` is CP, `cms-sync` is legacy.

**Local preview:** `http://localhost:3000/api/preview?contentType=home&documentId=<entryId>&versionId=<branchId>&slug=/&locale=<locale>`
previews real CP content against a branch (create the branch and edit in the CP
Admin first; per page).

## The tool, and where the detail lives

Write entries with `vtex-cms` (`@decocms/vtex-cms`; `parity cms` mounts it). Its
README, in particular "Platform notes", is the reference for the API: this file
is only what a migrator must verify. Do not re-derive wire details here.

## Entry shape: two shapes, preserve the one you were given

- The storefront's data-plane parser accepts `sections` only as an array
  (`Array.isArray(...) ? ... : []`). An entry whose `sections` is the keyed
  `{ $fnType: "array", values: { <id>: {...} } }` dict can commit, read back
  byte-identical, and **render zero sections**.
- The Admin editor needs the opposite for entries it authored: collections keyed
  with `id` and `$position`. Convert those to plain arrays and the storefront still
  renders but the editor shows "Application error".
- So: entries created by API duplication end up as positional arrays; entries
  authored in the Admin keep their keyed collections. Detect by the presence of
  `id` / `$position` and never convert unconditionally. (`vtex-cms` implements this
  as `isAuthoredCollection` in `src/authoring.ts`, 0.1.9.)
- **Nested lists inside a section** (slides, cards, columns) moved during the
  project: one early note said "plain arrays", the later and better-evidenced rule
  was keyed canonical with `id`/`$position`, because plain arrays make the Admin
  say "This field can't be loaded". An empty list is an empty `$fnType` array, not
  `{}`. The safe rule in every reading: **pull an untouched entry of the same
  content type, copy its shape field by field, and open the result in the Admin
  after each commit.**
- Storefront side: data resolved for global sections and event pages reaches the
  component as objects with numeric keys, so `.filter is not a function` crashes the
  page until a recursive array normaliser runs in the data layer. Make components
  tolerate keyed objects.
- Server validation traps: `author` must be an e-mail; `RichText` next to other
  section types was rejected on some accounts; the generic `VALIDATION_ERROR` names
  no field.

**Verify three layers after every write:** the control-plane shape, the rendered
volume against the source (sections and text actually in the page; FastStore mounts
sections lazily, so the raw HTML and `/api/preview` can both look empty), and that
the entry opens in the Admin without an error. A regression test that keeps ids
because its fixture had ids is evidence the fix is real.

## Platform facts that look like bugs

- The store id is a separate value from the account and the workspace and is found
  through the entries API. Pass it explicitly: a wrong one answers `200 []`, which
  reads as "no content yet".
- The schema registry lives on a different host from everything else, and the
  published schema's `$id` is its version: read it before and after an upload.
- An app key and token authorise reads (MasterData, Catalog, CP data plane) but not
  control-plane writes, which need a token session. An earlier "API writes are
  impossible" conclusion was a URL-format error, not an authorisation limit.
- Entries cannot be created by POST, only by duplicating a template. A failure
  between duplicate and rename leaves orphan "- Copy" entries that the Admin cannot
  rename.
- The platform's `undo` endpoint **deletes** the entry; it does not revert a commit.
  Roll back from a backup file or from the platform's version history.

## Media in migrated content

Signed blob URLs expire (17 pages returned 403 on one account) and a source CDN's
keys rotate. Rehosting is two calls: `uploadFile` (file-manager GraphQL, the bytes)
then `createContent` (admin CMS GraphQL, registers it in the gallery so the Admin can
pick it). The IO GraphQL gateway wants the session cookie, not a bearer token (the
reverse of the CP REST API), and the gallery filter variables must be typed.
`vtex-cms media scan` / `media rehost` do this.

Rules the run taught: de-duplicate against the gallery; retry once (about 1 upload in
131 failed transiently); keep accented characters in file names; upload PDFs the same
way; swap URLs in the entry only **after** the upload; images inside Lexical rich text
are invisible to the scanner and need their own extraction. On one account 220
references were migrated and the pages verified at zero legacy hosts afterwards: that
is the check to repeat.
