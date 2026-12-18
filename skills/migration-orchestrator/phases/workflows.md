# Phase: workflows

Loaded by explicit path from `skills/migration-orchestrator/SKILL.md`.
Not a registered skill — no always-on cost.

### workflows
**Actions stay off.** Target repos are born with GitHub Actions **disabled**
(`repo-setup` step 0b, `target.actions: "disabled"`): the org's Actions minutes are
shared and limited. The workflow files below are still scaffolded and verified, but
they are inactive until go-live. Never `gh workflow run`, never enable Actions, and
never wait on a workflow run: gates run locally through `runner`, and the PR signal
is the preview deploy (see `agents/qa.md`). Re-enabling is a go-live step
(`parity.md`, "Go-live").

**Resumed migrations:** if `target.actions` is absent from state, disable Actions as
in `repo-setup` step 0b at the next round boundary and record it.

The target repo should be **born with CI/CD**. Where it comes from depends on the path:

- **deco-fresh → TanStack**: `deco-migrate` (the `migrate-script` phase) already
  scaffolds the CI workflows — `ci`, `parity`, `perf`, `playwright`, `react-doctor`,
  `lockfile-check`, `main-push-guard` (rendered from
  `decocms/blocks` `packages/blocks-cli/scripts/migrate/templates/*-yml.ts`). Here the
  `workflows` phase only **verifies** `.github/workflows/` has them and doesn't
  re-create. They run on every PR as scaffolded; keep Actions off and make the heavy
  ones opt-in before go-live (`phases/porting.md`, "Post-`deco-migrate` checklist").
- **template scaffold (vtex-io / wake / live-only → TanStack)**:
  ⚠️ **NEVER create a deploy workflow for `tanstack-deco`.** Deploys are handled by
  the **deco control plane**: its GitHub webhook builds every push to `main`, and its
  builder runs `wrangler deploy` with the site's own resources. Cloudflare Workers
  Builds is no longer the deploy path for these sites. If a `deploy.yml`,
  `preview.yml` or `sync-secrets.yml` exists in `.github/workflows/`, **delete it**
  before the first PR via runner:
  ```
  git rm .github/workflows/deploy.yml
  git commit -m "chore: remove deploy workflow (the deco control plane deploys on push)"
  git push
  ```

  ⛔ **NEVER run `wrangler deploy`, and never to "unblock" a failing deploy.**
  The template's `wrangler.jsonc` is not a placeholder file: `account_id`, the
  `DECO_KV` binding and the `deco-otel-tail` consumer point at **real resources in
  deco's Cloudflare account**. A local `wrangler deploy` fails whenever the CLI isn't
  authenticated into that account, and the tempting fix (deleting those keys until it
  succeeds) makes wrangler fall back to whatever account the local token *does* own,
  publishing the client's site on a stranger's account under a `*.workers.dev` URL
  nobody intended. If a deploy fails, read its logs in the control plane; the local
  deploy path is not the deploy path.

  **Step 1 — Give the worker its own identity.** The copied template still calls
  itself `storefront-tanstack`; deploying as-is collides with the template's own
  worker. Via runner, set both to the site slug in `wrangler.jsonc`:
  `"name"` (top level) and `"vars".DECO_SITE_NAME`. Leave `account_id`,
  `kv_namespaces` and `tail_consumers` untouched. Commit with the first PR.

  **When — `target.hosting`.** The contract asked whether the repo is born with deploy.
  `start` (the default) → run Step 2 now. `end` → skip Step 2 and Step 3 here: emit
  `parity event decision --data '{"surface":"hosting","decision":"end","why":"per the run contract"}'`,
  measure on the dev server, and `deployer` runs at go-live (`phases/parity.md`, "Go-live").
  Absent (a state from before the question) → treat as `start`, but since nothing
  authorised it, `[ask:hard-stop]` a `needs_approval` is parked as below **and said in the next status
  line every round** until it is answered: a site that never gets created is the
  failure this question exists for (the repo pushes to `main` and nothing deploys).

  **Step 2 — Host the site (dispatch `deployer`).** One agent replaces the old
  manual steps (platform flag + Cloudflare "Connect to Git"). It talks to the
  control plane through the `deco-control-plane` MCP server in the plugin's
  `.mcp.json`. Dispatch `deployer` with `site`, `repo` (`target.repo`), `org` (the
  Studio org that owns the site) and `target_dir`, `approved: false` first, and act
  on its status:

  | status | do |
  |---|---|
  | `not_connected` | `[ask:hard-stop]` (credential) Park "run `/mcp` once, pick `deco-control-plane` and log in with Studio". Re-dispatch after `/parity:decide` says it is done. |
  | `no_org` | `[ask:hard-stop]` (credential) The login has no verified org. Park "which org owns the site; it may need a deco admin to add them". |
  | `needs_approval` | `[ask:contract]` Creating a site writes to deco's production platform. Re-dispatch with `approved: true` only when `autonomy.authorized` holds `create-site:<slug>` (the contract message names it); otherwise `[ask:hard-stop]` park it with the arguments the agent returned. |
  | `app_not_installed` | `[ask:hard-stop]` Park the `installUrl` (install the deco-hosting GitHub App on the repo); re-dispatch once answered. |
  | `name_taken` | `[ask:hard-stop]` The slug belongs to another org, usually the legacy site being migrated. Park "name, or a deco admin moves the site". Never pick a name yourself, delegated or not. |
  | `preflight_failed` | Hand the failed checks to `builder` (usually a missing `DECO_KV` binding or `DECO_FAST_DEPLOY`), then re-dispatch. |
  | `hosted` | Commit `wrangler.jsonc` if `wranglerEdited`, record it as `target.productionUrl` with `parity state merge target --json '{"productionUrl":"<url>"}'` (never `source.prodUrl`: that is the prod side of every `parity run`). |

  For `deco-fresh`, `deco-migrate` already calls `SITE_CREATE` when
  `DECO_CONTROL_PLANE_TOKEN` and `DECO_ORG` are set. `deployer` checks `SITE_LIST`
  first and goes straight to verification when the site exists.

  **Step 3 — Verify.**
  1. Via runner: open the first PR. Wait ~3 minutes.
  2. Via runner: `gh pr view <pr> --json comments --jq '.comments[].author.login' | grep deco-hosting`
  3. **Bot commented** → the PR preview is live; the comment carries the preview URL
     to hand to the client. Phase done.
  4. **No comment after 3 min** → re-dispatch `deployer` for the deployment phase.
     Previews also depend on a control-plane flag (`pr-previews`); if the site is
     `hosted` and production deploys but previews never come, say so and use the
     production URL instead of waiting.

  Whatever the status, a parked deployer question does not stop the rest: port, fix and
  measure against the dev server while the hosting question waits, and emit
  `run-parked` only when nothing else can advance.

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
