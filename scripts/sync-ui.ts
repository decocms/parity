#!/usr/bin/env bun
/**
 * sync-ui.ts — vendors the deco design system (`@decocms/ui`) into this repo.
 *
 * `@decocms/ui` is MIT but is NOT published to npm — it lives as a workspace
 * subpackage of `github:decocms/studio` (`packages/ui`). Rather than a fragile
 * git-subpath install, we vendor its `src/` tree verbatim, pinned to a commit,
 * the same way `sync-skills.ts` vendors upstream knowledge. The cockpit app
 * (`packages/cockpit`) imports it through a path alias, so the components are
 * the EXACT deco ones — no fork, no hand-rolled CSS.
 *
 * Usage:
 *   bun run scripts/sync-ui.ts          # pull and update the vendored tree
 *   bun run scripts/sync-ui.ts --check  # fail (exit 1) if vendored tree drifted
 *
 * Point at a local studio checkout to avoid a network clone:
 *   STUDIO_REPO=/tmp/studio-ref bun run scripts/sync-ui.ts
 */
import { execSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/** The studio commit the vendored tree is pinned to. Bump deliberately. */
const STUDIO_REPO = "https://github.com/decocms/studio.git";
const STUDIO_COMMIT = "45b4a7da0afe9f3b63183108fb4ee8f94472ce78";
/** Subdirectory of the studio repo holding the design system. */
const UI_SRC = "packages/ui/src";
/** Where the vendored tree lands in this repo. */
const DEST = "packages/cockpit/vendor/decocms-ui";

/**
 * Excluded from the vendor, mirroring `@decocms/ui`'s own `files` field
 * (stories globbed out, plus `!src/foundations`): Storybook stories drag in
 * `@storybook` deps and the foundations are docs-only.
 */
function isExcluded(relPath: string): boolean {
  return relPath.endsWith(".stories.tsx") || relPath.split("/")[0] === "foundations";
}

const root = new URL("..", import.meta.url).pathname;
const checkOnly = process.argv.includes("--check");

/** Resolve a studio `src/` tree on disk, cloning at the pinned commit if needed. */
function resolveUiSrc(): { dir: string; cleanup: () => void } {
  const local = process.env.STUDIO_REPO;
  if (local) {
    const dir = join(local, UI_SRC);
    if (!existsSync(dir)) {
      throw new Error(`STUDIO_REPO=${local} has no ${UI_SRC}`);
    }
    return { dir, cleanup: () => {} };
  }
  const tmp = mkdtempSync(join(tmpdir(), "parity-sync-ui-"));
  // Fetch just the pinned commit — no history, no other branches.
  execSync(`git init -q "${tmp}"`, { stdio: "inherit" });
  execSync(`git -C "${tmp}" remote add origin "${STUDIO_REPO}"`, { stdio: "inherit" });
  execSync(`git -C "${tmp}" fetch -q --depth 1 origin ${STUDIO_COMMIT}`, { stdio: "inherit" });
  execSync(`git -C "${tmp}" checkout -q FETCH_HEAD`, { stdio: "inherit" });
  return { dir: join(tmp, UI_SRC), cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** Every non-excluded file under `dir`, as repo-relative POSIX paths. */
function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = relative(base, abs);
    if (isExcluded(rel)) continue;
    if (statSync(abs).isDirectory()) out.push(...walk(abs, base));
    else out.push(rel);
  }
  return out;
}

const { dir: srcDir, cleanup } = resolveUiSrc();
const destAbs = join(root, DEST);

try {
  const files = walk(srcDir);

  if (checkOnly) {
    let drifted = 0;
    for (const rel of files) {
      const to = join(destAbs, rel);
      if (!existsSync(to) || readFileSync(join(srcDir, rel)).compare(readFileSync(to)) !== 0) {
        console.log(`  DRIFT ${DEST}/${rel}`);
        drifted++;
      }
    }
    // A vendored file with no upstream counterpart is drift too — a stale copy.
    for (const rel of existsSync(destAbs) ? walk(destAbs) : []) {
      if (!files.includes(rel)) {
        console.log(`  STALE ${DEST}/${rel}`);
        drifted++;
      }
    }
    if (drifted > 0) {
      console.error(`\n${drifted} file(s) drifted from studio@${STUDIO_COMMIT.slice(0, 7)}.`);
      process.exit(1);
    }
    console.log(`  ok — ${files.length} file(s) match studio@${STUDIO_COMMIT.slice(0, 7)}`);
  } else {
    // Replace wholesale so a file deleted upstream disappears here too.
    rmSync(destAbs, { recursive: true, force: true });
    mkdirSync(destAbs, { recursive: true });
    for (const rel of files) {
      const to = join(destAbs, rel);
      mkdirSync(join(to, ".."), { recursive: true });
      cpSync(join(srcDir, rel), to);
    }
    console.log(`  wrote ${files.length} file(s) → ${DEST} (studio@${STUDIO_COMMIT.slice(0, 7)})`);
  }
} finally {
  cleanup();
}
