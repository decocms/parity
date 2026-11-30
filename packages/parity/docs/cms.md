# `parity cms`

Moved. The Content Platform CLI is its own package now, `@decocms/vtex-cms` (bin `vtex-cms`), so
it can be used without parity. `parity cms …` still runs the same command tree.

Reference: the [`@decocms/vtex-cms` README](https://www.npmjs.com/package/@decocms/vtex-cms).

`parity cms push` validates the payload against the published content-type schema before
committing and names the failing path (`✗ sections[0] RichText: …`). An unreadable schema, or one that
does not list the entry's content type, fails the push; `--no-validate` skips validation, and in
those two cases it also skips the renderability check and says so.
See "`push` validates against the published schema first" in the reference.

`parity cms io pages|show|media|pull` reads the **source** side of a VTEX IO → FastStore migration:
what the merchant edited in the IO store's Site Editor, per page and block, read-only. Log into the
IO account for it. See "Read a VTEX IO store's content: `io`" in the reference.

`parity cms skill` prints the agent guide that ships with the CLI. Give it to Copilot, Cursor or any
agent outside the parity plugin. `parity cms update --check` says whether a newer `vtex-cms` exists;
update it by updating parity: `npm install -g @decocms/parity@latest`.
