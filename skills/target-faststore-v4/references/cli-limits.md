# FastStore v4: CLI limits that look like bugs

Load before filing a defect against `@faststore/cli` or core: check the CLI source
first, these were each traced to code.

- **A custom `src/pages/_document.tsx` is copied and then silently rejected.** The
  CLI filters custom pages by an allowed-prefix list inside a try/catch; the build
  succeeds and the customisation never applies. In `@faststore/cli` 4.11.3
  `ALLOWED_PREFIX_PAGES = ["/pvt/account"]`: only pages under `/pvt/account` can be
  customised without modifying the CLI. The same list is why a route-based
  `robots.txt` is skipped with a warning.
- **Custom routes come only from plugins** (`/api/plugins/<path>`); there is no
  catch-all, and `/api/io/*` does not exist.
- **Run a production build from `.faststore/`**, not the repo root: core's
  `loadGeneratedSchema` reads `process.cwd()/@generated` (`src/server/index.ts`).
- **Config merge order** is core defaults, then the copied store config, then an
  optional local override. Hard-coded test URLs in the store config leak into every
  market.
- **Core patches by `patch-package` run in `postinstall`.** A patch that no longer
  matches the core version fails the build late: re-check patches on every bump.
