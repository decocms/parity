#!/usr/bin/env bun
/**
 * sync-skills.ts — re-pulls vendorized knowledge references from upstream repos.
 *
 * Usage:
 *   bun run scripts/sync-skills.ts          # pull and update
 *   bun run scripts/sync-skills.ts --check  # check for drift (exit 1 if any)
 *
 * Only pulls the compact references that are stored verbatim here.
 * Large files (hydration-fixes, navigation) stay as stubs — pull manually.
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface SyncEntry {
  /** Destination path in this repo. */
  dest: string;
  /** GitHub repo (owner/name). */
  repo: string;
  /** File path inside the repo. */
  path: string;
  /** If true, skip when --check finds drift (stubs managed manually). */
  stub?: boolean;
  /**
   * Sync every `.md` under `path` instead of a single file, with `dest` as the
   * destination directory.
   *
   * Listing a growing directory file-by-file fails the wrong way: someone adds
   * a reference upstream, nobody adds the line here, and the plugin quietly
   * ships without knowledge that exists — no drift, no warning, because a file
   * we never ask for cannot disagree with us. `knowledge/known-issues` is
   * explicitly designed to grow one subject at a time, so it is listed as a
   * directory and the gap closes itself.
   */
  dir?: boolean;
}

const ENTRIES: SyncEntry[] = [
  // Stack playbooks — authored in decocms/migrations, vendorized here so the
  // plugin still works for anyone without decocms org access.
  {
    dest: "skills/source-deco-fresh/SKILL.md",
    repo: "decocms/migrations",
    path: "source/deco-fresh/SKILL.md",
  },
  {
    dest: "skills/source-vtex-io/SKILL.md",
    repo: "decocms/migrations",
    path: "source/vtex-io/SKILL.md",
  },
  {
    dest: "skills/target-faststore-deco-file/SKILL.md",
    repo: "decocms/migrations",
    path: "target/faststore-deco-file/SKILL.md",
  },
  {
    dest: "skills/target-faststore-deco-file/references/bootstrapping.md",
    repo: "decocms/migrations",
    path: "target/faststore-deco-file/references/bootstrapping.md",
  },
  {
    dest: "skills/target-faststore-v4/SKILL.md",
    repo: "decocms/migrations",
    path: "target/faststore-v4/SKILL.md",
  },
  {
    dest: "skills/target-tanstack-deco/SKILL.md",
    repo: "decocms/migrations",
    path: "target/tanstack-deco/SKILL.md",
  },
  {
    dest: "skills/tools-reconcile-snapshot/SKILL.md",
    repo: "decocms/migrations",
    path: "tools/reconcile-snapshot/SKILL.md",
  },
  {
    dest: "skills/knowledge/known-issues/SKILL.md",
    repo: "decocms/migrations",
    path: "knowledge/known-issues/SKILL.md",
  },
  {
    dest: "skills/knowledge/known-issues/references",
    repo: "decocms/migrations",
    path: "knowledge/known-issues/references",
    dir: true,
  },
  // Same basenames, flat here; nested under references/ upstream.
  {
    dest: "skills/knowledge/perf",
    repo: "decocms/migrations",
    path: "knowledge/perf/references",
    dir: true,
  },
  {
    dest: "skills/knowledge/tanstack/jsx-migration.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/jsx-migration.md",
  },
  {
    dest: "skills/knowledge/tanstack/react-hooks-patterns.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/react-hooks-patterns.md",
  },
  {
    dest: "skills/knowledge/tanstack/search.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/search.md",
  },
  {
    dest: "skills/knowledge/vtex/invoke.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/SKILL.md",
  },
  // invoke.md is vendorized verbatim, and upstream's "Sub-documents" table links
  // these four as siblings (./problem.md, …). Vendorize them too so those links
  // resolve — hand-editing the table out of invoke.md would just drift on the
  // next sync.
  {
    dest: "skills/knowledge/vtex/problem.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/problem.md",
  },
  {
    dest: "skills/knowledge/vtex/architecture.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/architecture.md",
  },
  {
    dest: "skills/knowledge/vtex/generator.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/generator.md",
  },
  {
    dest: "skills/knowledge/vtex/troubleshooting.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/troubleshooting.md",
  },
  {
    dest: "skills/knowledge/vtex/fetch-cache.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-vtex-fetch-cache/SKILL.md",
  },
  // Stubs — too large to store verbatim, update manually when needed.
  {
    dest: "skills/knowledge/tanstack/hydration-fixes.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/hydration-fixes.md",
    stub: true,
  },
  {
    dest: "skills/knowledge/tanstack/navigation.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/navigation.md",
    stub: true,
  },
];

const checkOnly = process.argv.includes("--check");
const root = new URL("..", import.meta.url).pathname;
let drifted = 0;
let unreachable = 0;
let compared = 0;

function fetchFile(repo: string, path: string): string {
  const b64 = execSync(`gh api repos/${repo}/contents/${path} --jq '.content'`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  return Buffer.from(b64, "base64").toString("utf8");
}

/** The `.md` filenames directly under an upstream directory. */
function listDir(repo: string, path: string): string[] {
  const out = execSync(`gh api repos/${repo}/contents/${path} --jq '.[].name'`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return out.split("\n").filter((n) => n.endsWith(".md"));
}

/** Compare one upstream file against its vendored copy, or write it. */
function syncOne(repo: string, upstreamPath: string, dest: string) {
  let upstream: string;
  try {
    upstream = fetchFile(repo, upstreamPath);
  } catch {
    console.warn(`  UNREACHABLE ${dest} — could not fetch ${repo}:${upstreamPath}`);
    unreachable++;
    return;
  }
  compared++;

  const destAbs = join(root, dest);
  if (existsSync(destAbs)) {
    const local = readFileSync(destAbs, "utf8");
    if (local === upstream) {
      if (!checkOnly) console.log(`  ok    ${dest}`);
      return;
    }
    if (checkOnly) {
      console.log(`  DRIFT ${dest}`);
      drifted++;
      return;
    }
  }
  mkdirSync(dirname(destAbs), { recursive: true });
  writeFileSync(destAbs, upstream, "utf8");
  console.log(`  wrote ${dest}`);
}

for (const entry of ENTRIES) {
  if (entry.stub) {
    if (checkOnly) console.log(`  [stub] ${entry.dest} — managed manually`);
    continue;
  }

  if (entry.dir) {
    let names: string[];
    try {
      names = listDir(entry.repo, entry.path);
    } catch {
      console.warn(`  UNREACHABLE ${entry.dest}/ — could not list ${entry.repo}:${entry.path}`);
      unreachable++;
      continue;
    }
    // An upstream directory that lists nothing is not "in sync", it is a
    // directory we failed to read — the same silent pass a fetch failure used
    // to produce, one level up.
    if (names.length === 0) {
      console.warn(`  UNREACHABLE ${entry.dest}/ — upstream listed 0 markdown files`);
      unreachable++;
      continue;
    }
    for (const name of names) {
      syncOne(entry.repo, `${entry.path}/${name}`, `${entry.dest}/${name}`);
    }
    continue;
  }

  syncOne(entry.repo, entry.path, entry.dest);
}

/**
 * A fetch that failed used to print a warning and let the run exit 0, so
 * `--check` reported "no drift" having compared nothing — which is exactly
 * what an expired `gh` token looks like. An unreachable upstream is an
 * unknown, not an agreement, and this gate exists to refuse that specific
 * green tick.
 */
if (unreachable > 0) {
  console.error(
    `\n${unreachable} upstream path(s) unreachable — nothing was compared for those. ` +
      `This is not "no drift"; check \`gh auth status\` and org access.`,
  );
  process.exit(1);
}

if (compared === 0) {
  console.error("\nCompared 0 files. Either ENTRIES is empty or every fetch failed — treat as a failure.");
  process.exit(1);
}

if (checkOnly && drifted > 0) {
  console.error(`\n${drifted} file(s) drifted. Run without --check to update.`);
  process.exit(1);
}

console.log(`\n${checkOnly ? "checked" : "synced"} ${compared} file(s) — no drift`);
