# Which package manager the target uses

The one place this rule lives. Loaded by explicit path from `repo-setup`,
`scout find-conventions`, and the target playbooks; everything else reads
`state.conventions.packageManager` and does not re-derive it.

A pristine TanStack scaffold once failed to install because the `runner` read
`package.json`, saw prose saying `npm install`, and ran npm. The template
commits only a `bun.lock`, so npm ignored the pin, resolved a newer
`@decocms/tanstack` whose peer range no longer matched the pinned
`@tanstack/react-start`, and a `builder` then spent a cycle diagnosing a
"dependency conflict" that was a wrong command. Prose describes what someone
once typed; the lockfile is what the versions were resolved with.

## 1. Decide from evidence, in this order

1. `bun.lock` / `bun.lockb` → bun
2. `pnpm-lock.yaml` → pnpm
3. `yarn.lock` → yarn
4. `package-lock.json` → npm
5. `packageManager` in `package.json`
6. The install command the target's own CI workflow runs (`.github/workflows/`)
7. `README` / `AGENTS.md` prose — last, and it loses to any lockfile above.

Two lockfiles → stop and ask. No lockfile and no other evidence → ask; never
default to npm.

## 2. Install the frozen form

`bun install --frozen-lockfile` · `pnpm install --frozen-lockfile` ·
`yarn install --immutable` (yarn 2+) or `--frozen-lockfile` (yarn 1) · `npm ci`.

That installs the versions the lockfile pins. If an install changes the
lockfile on a pristine scaffold, the wrong tool is in use: stop, and do not
commit the lockfile change.

## 3. A resolution error on untouched code is a "wrong tool?" question first

A peer-dependency or resolution error on a scaffold nobody has edited: check
section 1 against the command that ran, before changing any dependency. Never
reach for `--legacy-peer-deps` or `--force`.

## 4. Gates run in dependency order

`scout find-conventions` records the manager and writes `conventions.gates`
with that tool's commands, in the order they must run. Where typecheck needs
generated files (route trees, schema or manifest generators), the build or
generate step comes first. Read `package.json` scripts and which generated
files are gitignored, and say so in the gate list: on a fresh clone,
`typecheck` fails until `src/routeTree.gen.ts` exists.

## 5. Record it once

`repo-setup` writes `conventions.packageManager` (`"bun"|"pnpm"|"yarn"|"npm"`)
to state right after the scaffold; a resume reads it. Build and dev commands
dispatched to `runner`, `builder`, `porter`, `fixer` use that tool's form.
