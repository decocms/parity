# `parity cms`

Moved. The Content Platform CLI is its own package now, `@decocms/vtex-cms` (bin `vtex-cms`), so
it can be used without parity. `parity cms …` still runs the same command tree.

Reference: the [`@decocms/vtex-cms` README](https://www.npmjs.com/package/@decocms/vtex-cms).

`parity cms push` validates the payload against the published content-type schema before
committing and names the failing path (`✗ sections[0] RichText: …`). An unreadable schema, or one that
does not list the entry's content type, fails the push; `--no-validate` skips validation, and in
those two cases it also skips the renderability check and says so.
See "`push` validates against the published schema first" in the reference.
