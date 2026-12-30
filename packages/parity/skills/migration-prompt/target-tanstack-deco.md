## Target: TanStack Start + Deco CMS (@decocms/blocks 8)

Generate the migrated storefront as a TanStack Start / Cloudflare Workers site on
@decocms/blocks 8. In v8 the framework glue is SITE code, not a package: do not
re-create v7's invoke/ctx/RequestContext/useCart shims. Versions are pinned in
`DECO_V8_VERSIONS` (`src/migrate/targets/index.ts`); `^8.4` is a floor (8.0.0 is an
accidental v7 build).

### Setup (once)
- Clone: `gh repo clone decocms/tanstack-storefront <name>`, `bun install`, `bun run dev` → http://localhost:5173
- Packages: `@decocms/blocks`, `@decocms/tanstack`, `@decocms/apps-vtex`, `@decocms/compat-v7` (pure v7 helpers: matchers, commerce types, device) — all `^8.4`.

### Layout (v8)
- `.deco/index.ts` — the block map (section key → component); `.deco/blocks/*.json` — saved content. `.deco/schema.gen.json` must say `blocksMajor: 8` (Studio only recognises v8 by it).
- `src/cms.ts` — CMS setup; `src/routes/$.tsx` (+ `index.tsx`) — the catch-all page route.
- `src/sections/<Name>.tsx` — a section is the CMS unit (mirror of Fresh's sections/); its exported `Props` is the schema.
- `src/server/*.functions.ts` — one `createServerFn` per invoke key (VTEX: explicit `sc`, one `Set-Cookie` per header, `markPrivate()` on cart/user, HttpOnly cookies on the server).
- Worker entry, cache and images belong to the site: start from `examples/tanstack-worker-smoke` in `decocms/blocks`; never copy v7's worker or `Image`.
- No async section rendering in v8: `/deco/render` does not exist, deferred sections are a render-strategy difference, not a defect.

### CLI
- `bun run dev` / `bun run build`
- `parity deps --dir .` after every install — `@tanstack/react-router`/`react-start` must be at least what the installed `@decocms/tanstack` is built against (older builds fine, then every page 500s).
- `bunx deco schema && bunx deco content && bunx deco check` — 0 errors is the content gate; run after adding a section.

### Styling
**Tailwind** (utility classes) and CSS Modules for overrides, NOT SCSS design-token
variables (that's FastStore v4). The captured Tailwind classes per component are the
starting point; cross-check against the prod screenshots.

### Commerce (VTEX)
`@decocms/apps-vtex` is the thin client; call it from server functions rather than
writing raw GraphQL/REST. Never rename saved block types.

### Site still on v7
`manifest.gen.ts` / `invoke.gen.ts` / `bun run predev`, `createDecoWorkerEntry` and
`/deco/invoke` are v7. A v7 site is upgraded with the `deco-v7-to-v8-migration` script
from `decocms/blocks` (intake kind `framework-upgrade`), not hand-edited.
