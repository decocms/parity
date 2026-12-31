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

## 6. Disk: every worktree installs, the package manager shares

Each agent worktree runs its own frozen install (section 2): that keeps the lockfile the source of
truth and lets a worktree change its own dependencies without touching anyone else's. Do not share
`node_modules` by hand (symlink, `cp -al`, a copy of the main checkout's): a seeded tree can drift
from the lockfile with nothing to notice it, and the install is what guarantees determinism.
What can be shared is the package manager's own cache, and that depends on the tool:

| Tool | Per-worktree cost |
| --- | --- |
| bun | Hardlinks from the global cache (`~/.bun/install/cache`) by default on Linux and Windows, clones on macOS: N worktrees cost about one copy plus the files that differ. Needs the cache and the worktrees on the **same filesystem**, or bun falls back to copying. Do not pass `--backend=symlink`. |
| pnpm | Hardlinks from its content-addressed store, same filesystem caveat. |
| yarn 1, npm | A full copy per worktree. A measured yarn 1 target held ~1 GB of `node_modules` per worktree (15 worktrees ≈ 15 GB, link count 1). The cost is real; the only lever is fewer, shorter-lived worktrees. |

- **Fewer worktrees is the lever for yarn 1 / npm.** Remove a worktree after its PR merges or closes
  (`phases/triage-fix.md`, step 5); `parity capacity` already counts ~1 GB of disk per agent, so it
  admits fewer agents when the disk is tight.
- **Never edit a file under `node_modules`** on a hardlinking tool: the inode is shared with the
  cache and every other worktree, and bun hands the edited file to every later install from that
  cache. Patch through the tool (`bun patch`, `patch-package`).
- **Under the hub, nothing is hardlinked.** Its agents and the builds it runs install with
  `BUN_OPTIONS=--backend=copyfile` (not on macOS, whose clone is already private) and pnpm's
  `package-import-method=clone-or-copy` (`UNSHARED_INSTALL` in `src/hub/dispatch.ts`): a clone
  (APFS, btrfs, XFS) still shares the disk until written, ext4 pays a full copy per worktree like
  yarn 1 and npm. The cache stays warm, which is most of the time saved (measured on ext4, a small
  project, warm cache: bun 1.5 → 0.1–0.2 s, pnpm 4.2 → 1.3 s, npm 5.3 → 1.6 s, yarn 1 9.0 → 2.0 s).
- **Check what you got:** `stat -c %h node_modules/<pkg>/package.json` (Linux) prints a link count
  above 1 when files are shared; 1 means the install copied.
- A target carrying both `bun.lock` and `yarn.lock` is a "two lockfiles" stop (section 1), not a
  place to pick the cheaper tool: which one CI uses decides.
