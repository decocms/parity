# Phase: workflows

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### workflows
The target repo should be **born with CI/CD**. Where it comes from depends on the path:

- **deco-fresh → TanStack**: `deco-migrate` (the `migrate-script` phase) already
  scaffolds the CI workflows — `ci`, `parity`, `perf`, `playwright`, `react-doctor`,
  `lockfile-check`, `main-push-guard` (rendered from
  `decocms/blocks` `packages/blocks-cli/scripts/migrate/templates/*-yml.ts`). Here the
  `workflows` phase only **verifies** `.github/workflows/` has them and doesn't
  re-create.
- **template scaffold (vtex-io / live-only → TanStack)**:
  ⚠️ **NEVER create a deploy workflow for `tanstack-deco`.** Deploys are handled
  exclusively by the **Cloudflare Workers Builds GitHub App** — no workflow files
  needed. If a `deploy.yml` (or similar) exists in `.github/workflows/`, **delete
  it** before the first PR via runner:
  ```
  rm .github/workflows/deploy.yml
  git commit -am "remove: deploy workflow (CF Workers Builds handles this)"
  git push
  ```
  The app detects pushes to `main` and posts per-PR preview links via the
  `cloudflare-workers-and-pages` bot.

  ⛔ **NEVER run `wrangler deploy`, and never to "unblock" a failing deploy.**
  The template's `wrangler.jsonc` is not a placeholder file — `account_id`,
  the `DECO_KV` / `SITES_KV` ids and the `deco-otel-tail` consumer are **real
  resources in deco's Cloudflare account**. A local `wrangler deploy` fails
  whenever the CLI isn't authenticated into that account, and the tempting fix —
  deleting those keys until it succeeds — makes wrangler fall back to whatever
  account the local token *does* own, publishing the client's site on a stranger's
  account under a `*.workers.dev` URL nobody intended. Deploys happen **only**
  through Workers Builds. If `wrangler deploy` fails, do not debug it: the local
  deploy path is not the deploy path.

  **Step 1 — Give the worker its own identity.** The copied template still calls
  itself `storefront-tanstack`; deploying as-is collides with the template's own
  worker. Via runner, set both to the site slug in `wrangler.jsonc`:
  `"name"` (top level) and `"vars".DECO_SITE_NAME`. Leave `account_id`,
  `kv_namespaces` and `tail_consumers` untouched. Commit with the first PR.

  **Step 2 — Point the site at the right deploy platform.** The site record on the
  deco platform carries a `platform` setting that decides who deploys it; for a
  migrated TanStack site it must be **`cfworkers-builds`**. Left unset, the legacy
  deco deploy bot picks the site up instead — it does not work for these sites, so
  the symptom is a deploy that keeps failing for reasons unrelated to the code. Do
  this **before** Step 3, so the first push is already routed correctly.

  Changing it is a write to deco's production platform data, so it is **not** the
  agent's call to make unprompted: only attempt it with credentials already present
  on the machine *and* explicit approval from the user for that specific change.
  Otherwise — and this is the normal path — ask:

  > This site needs its platform set to `cfworkers-builds` before we connect the
  > deploy, so the legacy deco deploy bot doesn't try to deploy it (it doesn't work
  > for migrated sites). If you have access to the deco platform settings, set it
  > there; otherwise ask someone on the deco team to flip it for this site.
  >
  > Confirm when done.

  **Step 3 — Connect the repo in Cloudflare (this is the whole deploy setup).**
  Creating the Workers & Pages app pointed at the repo is the only manual step,
  and it is the user's to do — the agent cannot and should not do it. Ask for it
  explicitly rather than waiting to discover it's missing:

  > To get a preview URL for this site, connect the repo to Cloudflare:
  >
  > 1. Go to https://dash.cloudflare.com → **Workers & Pages**
  > 2. **Create application** → **Workers** → **Connect to Git**
  > 3. Select the repository `<owner/repo>`, branch `main`
  > 4. Leave the build settings at their defaults and click **Save and Deploy**
  >
  > Make sure you're in the **deco account** (top-left account switcher) — not a
  > personal one. Confirm when done and I'll verify the deploy.

  **Step 4 — Verify.**
  1. Via runner: open the first PR. Wait ~3 minutes.
  2. Via runner: `gh pr view <pr> --json comments --jq '.comments[].author.login' | grep cloudflare`
  3. **Bot commented** → Workers Builds is live; the comment carries the preview
     URL to hand to the client. Verify `gh secret list` has `CLOUDFLARE_API_TOKEN`
     and `CLOUDFLARE_ACCOUNT_ID`. Phase done.
  4. **No comment after 3 min** → the app was not connected. Re-send the Step 3
     instructions; do not attempt a deploy on the user's behalf.
  5. **Deploy runs but fails oddly** (errors that don't match the code) → check
     Step 2 actually landed before assuming a code problem.

  If richer CI (parity/perf/playwright) is wanted, import those yml from the
  blocks-cli migrate templates separately.

- **FastStore v4**: use the FastStore release workflow pattern.
- **FastStore Next**: no deploy workflow either, but for a different reason
  than `tanstack-deco` — WebOps builds straight from `discovery.config.js` +
  `package.json` scripts (`next build`), no CLI, no GitHub App. Do NOT add a
  `deploy.yml`. Two accommodations WebOps needs that look wrong to a generic
  Node reviewer but are load-bearing — do not "fix" them: (1) build-time
  tooling (`tsx`, `@decocms/blocks-cli`, `@graphql-codegen/cli`, `prettier`,
  `@types/react`) sits in `dependencies`, not `devDependencies`, because
  WebOps production installs skip devDependencies; (2) branch names must not
  contain a second `/` (dependabot.yml's `separator: "-"` exists for this).
  Staging validation happens on the WebOps-provisioned preview domain;
  `src/proxy.ts`'s reverse-proxy pattern (see `skills/target-faststore-deco-file/SKILL.md`)
  supports a route-by-route cutover instead of an all-or-nothing DNS switch.

⚠️ The "never create a deploy workflow / delete if present" rule is EXCLUSIVE to
`tanstack-deco`. FastStore v4 uses the CLI and has its own process; FastStore
Next uses WebOps and has its own (see above) — neither needs a workflow file,
but for unrelated reasons, so don't merge the two rationales.
