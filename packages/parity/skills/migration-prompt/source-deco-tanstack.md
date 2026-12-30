## Source: Deco on TanStack Start
Sections live in `src/sections/*.tsx` (React); saved content in `.deco/blocks/*.json`.
**v7** (@decocms/blocks 7, @decocms/tanstack): the framework packages own the worker,
invoke (`/deco/invoke` keys in generated `invoke.gen.ts`), the manifest (`manifest.gen.ts`)
and async section rendering. **v8**: that is site code — `.deco/index.ts` (block map),
`src/server/*.functions.ts` (one `createServerFn` per invoke key), the site's own worker
entry and cache; no async rendering. Read the major from `package.json` /
`.deco/schema.gen.json` (`blocksMajor`) before assuming either layout.
