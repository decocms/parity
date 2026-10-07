# `parity cms`

Moved. The Content Platform CLI is its own package now, `@decocms/vtex-cms` (bin `vtex-cms`), so
it can be used without parity. `parity cms …` still runs the same command tree.

Reference: [`packages/vtex-cms/README.md`](../../vtex-cms/README.md).

`parity cms push` validates the payload against the published content-type schema before
committing and names the failing path (`✗ sections[0] RichText: …`); `--no-validate` skips it.
See "`push` validates against the published schema first" in the reference.
