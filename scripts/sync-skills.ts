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
 *
 * Upstream text can name customers. Replace those names before you commit a sync
 * (see AGENTS.md); `--check` reports the edited files as drift until upstream is clean.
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
  /**
   * Git ref (branch, tag or commit) to read from; default is the repo's default
   * branch. v8 knowledge is pinned to a commit so `--check` flags upstream
   * changes as drift we review, instead of the vendored copy moving silently.
   */
  ref?: string;
  /**
   * Local fragment (under scripts/sync-local/) appended to the upstream text on
   * write and on compare. For parity-only additions to an otherwise upstream
   * playbook: the knowledge-reference tables point at skills/knowledge/**, which
   * does not exist in decocms/migrations. Without it the choice is dropping the
   * addition or giving up the sync for the whole file.
   */
  suffix?: string;
}

/**
 * The deco blocks commit `deco-v8` knowledge is vendorized from. Bump it
 * deliberately: run `sync-skills`, read the diff, commit both.
 */
const BLOCKS_V8_REF = "2fe118ee9b6958e8bad670bc1e54bfda71dd16c1";
/**
 * The last blocks commit that still shipped the v7 skills; the next one
 * (`one skills folder, one skill per package`) deleted `.cursor/skills/**` and
 * `deco-to-tanstack-migration`. Without the pin those entries are unreachable
 * and \`--check\` fails for a reason that is not drift.
 */
const BLOCKS_V7_REF = "762d99c7c97fe387a314fd8972a061dc19330f52";
const V8_SKILL = ".agents/skills/deco-v7-to-v8-migration";

/**
 * Vendorized files that describe the v7 framework packages (`@decocms/start`,
 * `invoke.gen.ts`, `/deco/render`…). A v8 site has none of that, so an agent
 * following them on a v8 target writes code that cannot work. The banner is
 * applied on write and on compare, so it never reads as drift.
 */
const V7_ONLY = new Set([
  "skills/knowledge/vtex/invoke.md",
  "skills/knowledge/vtex/problem.md",
  "skills/knowledge/vtex/architecture.md",
  "skills/knowledge/vtex/generator.md",
  "skills/knowledge/vtex/troubleshooting.md",
  "skills/knowledge/vtex/fetch-cache.md",
  "skills/knowledge/known-issues/references/package-split-7x.md",
  "skills/knowledge/known-issues/references/cms-studio-decofile.md",
]);
const V7_BANNER =
  "> **v7 only.** This describes the deco v7 framework packages. For a v8 site read `skills/knowledge/deco-v8/SKILL.md` instead.\n\n";

/** Insert the banner after YAML front matter when there is one. */
export function withV7Banner(text: string): string {
  const fm = /^---\n[\s\S]*?\n---\n\n?/.exec(text);
  const at = fm ? fm[0].length : 0;
  return text.slice(0, at) + V7_BANNER + text.slice(at);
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
    suffix: "scripts/sync-local/target-faststore-deco-file.md",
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
    suffix: "scripts/sync-local/target-faststore-v4.md",
  },
  {
    dest: "skills/target-tanstack-deco/SKILL.md",
    repo: "decocms/migrations",
    path: "target/tanstack-deco/SKILL.md",
    // The v8 layout (PR #684) is owned here; upstream still describes v7 only.
    // Fold upstream changes in by hand: --check reports nothing for this file.
    stub: true,
  },
  // faststore-v4's upstream grew a references/ directory its SKILL.md links to.
  {
    dest: "skills/target-faststore-v4/references",
    repo: "decocms/migrations",
    path: "target/faststore-v4/references",
    dir: true,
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
    ref: BLOCKS_V7_REF,
  },
  {
    dest: "skills/knowledge/tanstack/react-hooks-patterns.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/react-hooks-patterns.md",
    ref: BLOCKS_V7_REF,
  },
  {
    dest: "skills/knowledge/tanstack/search.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/search.md",
    ref: BLOCKS_V7_REF,
  },
  {
    dest: "skills/knowledge/vtex/invoke.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/SKILL.md",
    ref: BLOCKS_V7_REF,
  },
  // invoke.md is vendorized verbatim, and upstream's "Sub-documents" table links
  // these four as siblings (./problem.md, …). Vendorize them too so those links
  // resolve — hand-editing the table out of invoke.md would just drift on the
  // next sync.
  {
    dest: "skills/knowledge/vtex/problem.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/problem.md",
    ref: BLOCKS_V7_REF,
  },
  {
    dest: "skills/knowledge/vtex/architecture.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/architecture.md",
    ref: BLOCKS_V7_REF,
  },
  {
    dest: "skills/knowledge/vtex/generator.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/generator.md",
    ref: BLOCKS_V7_REF,
  },
  {
    dest: "skills/knowledge/vtex/troubleshooting.md",
    repo: "decocms/blocks",
    path: ".cursor/skills/deco-server-functions-invoke/troubleshooting.md",
    ref: BLOCKS_V7_REF,
  },
  // skills/knowledge/vtex/fetch-cache.md is no longer synced: blocks deleted the v7 skill it
  // came from, and parity now carries a lesson upstream never had (the segment in the cache key).
  // Deco v8: the blocks repo's own v7→v8 migration skill (script excluded —
  // it runs from a blocks checkout, not from here).
  {
    dest: "skills/knowledge/deco-v8/SKILL.md",
    repo: "decocms/blocks",
    path: `${V8_SKILL}/SKILL.md`,
    ref: BLOCKS_V8_REF,
  },
  {
    dest: "skills/knowledge/deco-v8/references",
    repo: "decocms/blocks",
    path: `${V8_SKILL}/references`,
    dir: true,
    ref: BLOCKS_V8_REF,
  },
  // Stubs — too large to store verbatim, update manually when needed.
  {
    dest: "skills/knowledge/tanstack/hydration-fixes.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/hydration-fixes.md",
    ref: BLOCKS_V7_REF,
    stub: true,
  },
  {
    dest: "skills/knowledge/tanstack/navigation.md",
    repo: "decocms/blocks",
    path: ".agents/skills/deco-to-tanstack-migration/references/navigation.md",
    ref: BLOCKS_V7_REF,
    stub: true,
  },
];

const checkOnly = process.argv.includes("--check");
const root = new URL("..", import.meta.url).pathname;
let drifted = 0;
let unreachable = 0;
let compared = 0;

const refQuery = (ref?: string) => (ref ? `?ref=${ref}` : "");

function fetchFile(repo: string, path: string, ref?: string): string {
  const b64 = execSync(`gh api 'repos/${repo}/contents/${path}${refQuery(ref)}' --jq '.content'`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  return Buffer.from(b64, "base64").toString("utf8");
}

/** The `.md` filenames directly under an upstream directory. */
function listDir(repo: string, path: string, ref?: string): string[] {
  const out = execSync(`gh api 'repos/${repo}/contents/${path}${refQuery(ref)}' --jq '.[].name'`, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return out.split("\n").filter((n) => n.endsWith(".md"));
}

/** Compare one upstream file against its vendored copy, or write it. */
function syncOne(repo: string, upstreamPath: string, dest: string, ref?: string, suffix?: string) {
  let upstream: string;
  try {
    upstream = fetchFile(repo, upstreamPath, ref);
    if (V7_ONLY.has(dest)) upstream = withV7Banner(upstream);
    if (suffix) upstream += `\n${readFileSync(join(root, suffix), "utf8")}`;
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
      names = listDir(entry.repo, entry.path, entry.ref);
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
      syncOne(entry.repo, `${entry.path}/${name}`, `${entry.dest}/${name}`, entry.ref);
    }
    continue;
  }

  syncOne(entry.repo, entry.path, entry.dest, entry.ref, entry.suffix);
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
