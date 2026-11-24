import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Source, SourceComponent, SourceInventory } from "./types.ts";
import { walkFiles } from "./walk.ts";

/**
 * Deco on TanStack Start — a site already on `@decocms/*`, in v7 (framework
 * packages: `@decocms/tanstack`, generated manifest/invoke) or v8 (the same
 * work is site code: `.deco/index.ts`, `src/server/*.functions.ts`). The major
 * decides where sections, invoke and content live, so it is the one fact this
 * source records; everything else follows from it.
 */
export type DecoMajor = 6 | 7 | 8;

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
};

/** `^8.4`, `~7.86.1`, `>=8`, `8.x`, `workspace:^8` → 8. Anything with no digit (`latest`, `*`) → null. */
function majorOf(range: unknown): number | null {
  const m = typeof range === "string" ? /(\d+)/.exec(range) : null;
  return m ? Number(m[1]) : null;
}

/**
 * The deco TanStack major of the project at `dir`, or null when it is not one.
 * Resolved version in `node_modules` wins over the declared range (a `latest`
 * or `*` range says nothing); `@decocms/blocks` wins over the binding, which
 * only follows it. `@decocms/start` is the pre-split framework: always 6.
 */
export function detectDecoTanstackMajor(dir: string): DecoMajor | null {
  const pkg = readJson(join(dir, "package.json"));
  if (!pkg) return null;
  const deps = { ...(pkg.devDependencies as object), ...(pkg.dependencies as object) } as Record<string, string>;
  for (const name of ["@decocms/blocks", "@decocms/tanstack"]) {
    if (!(name in deps)) continue;
    const resolved = readJson(join(dir, "node_modules", name, "package.json"))?.version;
    const major = majorOf(resolved) ?? majorOf(deps[name]);
    // A `latest`/`*` range on a deco dependency is still deco TanStack; the
    // current line is the honest guess.
    if (major === null) return 8;
    return major >= 8 ? 8 : major === 7 ? 7 : 6;
  }
  return "@decocms/start" in deps ? 6 : null;
}

/**
 * The major of a migration TARGET checkout: the schema Studio reads
 * (`.deco/schema.gen.json` → `blocksMajor`) is the authority, package.json the
 * fallback for a target that has not generated one yet.
 */
export function candidateMajor(targetDir: string): DecoMajor | null {
  const m = readJson(join(targetDir, ".deco", "schema.gen.json"))?.blocksMajor;
  if (m === 6 || m === 7 || m === 8) return m;
  return detectDecoTanstackMajor(targetDir);
}

const GLOBAL_HINT = /\b(header|footer|navbar|menu|topbar)\b/i;

/**
 * Section keys the block map registers (`site/sections/X.tsx`, `website/sections/Y.tsx`): the names
 * prod pages declare in `data-manifest-key`. An upgraded site keeps the v7 names there. Import
 * paths (`../src/sections/X`) are not keys.
 */
function blockMapKeys(repoDir: string): string[] {
  const p = join(repoDir, ".deco", "index.ts");
  if (!existsSync(p)) return [];
  const text = readFileSync(p, "utf8");
  return [...new Set([...text.matchAll(/["'`]((?!src\/|\.)(?:[\w.-]+\/)+sections\/[^"'`\s]+\.[jt]sx?)["'`]/g)].map((m) => m[1] as string))];
}

function inventory(repoDir: string): SourceInventory {
  const major = detectDecoTanstackMajor(repoDir);
  const components: SourceComponent[] = [];
  const mapKeys = blockMapKeys(repoDir);
  for (const rel of walkFiles(join(repoDir, "src", "sections"), [".tsx"])) {
    const key = rel.replace(/\.tsx$/, "");
    // Only the site's own namespace: `commerce/sections/Hero.tsx` is an app's section, not this one.
    const aliases = mapKeys.filter((k) => k.startsWith("site/") && k.endsWith(`/sections/${rel}`));
    components.push({
      name: key,
      file: join("src", "sections", rel),
      role: "section",
      scope: GLOBAL_HINT.test(key) ? "global" : "page",
      ...(aliases.length ? { aliases } : {}),
    });
  }
  const notes = [
    `Source: deco on TanStack Start, @decocms/blocks major ${major ?? "unknown"}. Sections (src/sections) are the CMS unit.`,
  ];
  const blocks = walkFiles(join(repoDir, ".deco", "blocks"), [".json"]).length;
  if (blocks) notes.push(`.deco/blocks has ${blocks} saved content blocks.`);
  if (major === 8) {
    if (existsSync(join(repoDir, ".deco", "index.ts"))) notes.push("v8: .deco/index.ts is the block map.");
    const fns = walkFiles(join(repoDir, "src", "server"), [".functions.ts"]);
    if (fns.length) notes.push(`v8: ${fns.length} server function file(s) in src/server (invoke is createServerFn per key).`);
  } else {
    const gen = walkFiles(join(repoDir, "src"), [".gen.ts"]);
    if (gen.length) notes.push(`v7: generated ${gen.join(", ")} (manifest/invoke keys).`);
  }
  return { components, notes };
}

export const decoTanstack: Source = {
  kind: "deco-tanstack",
  label: "Deco (TanStack Start)",
  detect: (dir) => detectDecoTanstackMajor(dir) !== null,
  inventory,
  playbook: `## Source: Deco on TanStack Start
Sections live in \`src/sections/*.tsx\` (React); saved content in \`.deco/blocks/*.json\`.
**v7** (@decocms/blocks 7, @decocms/tanstack): the framework packages own the worker,
invoke (\`/deco/invoke\` keys in generated \`invoke.gen.ts\`), the manifest (\`manifest.gen.ts\`)
and async section rendering. **v8**: that is site code — \`.deco/index.ts\` (block map),
\`src/server/*.functions.ts\` (one \`createServerFn\` per invoke key), the site's own worker
entry and cache; no async rendering. Read the major from \`package.json\` /
\`.deco/schema.gen.json\` (\`blocksMajor\`) before assuming either layout.`,
};

/** The TanStack packages `@decocms/tanstack` binds to. */
const TANSTACK_BOUND = ["@tanstack/react-router", "@tanstack/react-start"] as const;

const semverTuple = (v: unknown): [number, number, number] | null => {
  const m = typeof v === "string" ? /(\d+)\.(\d+)\.(\d+)/.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const older = (a: [number, number, number], b: [number, number, number]) =>
  a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];

export interface TanstackPinDrift {
  name: string;
  installed: string;
  /** The exact version the installed `@decocms/tanstack` is built and tested against. */
  builtAgainst: string;
}

/**
 * TanStack packages installed OLDER than what the installed `@decocms/tanstack`
 * is built against. The deco packages float (`^8.4`) while the template pins
 * TanStack exactly, so a fresh install pairs a new binding with an old router:
 * the build passes and every page answers 500 at runtime ("decoStreamHandler
 * requires @tanstack/react-router >=…"). Read from `node_modules`, so run it after
 * an install. `null` = cannot tell (no install, no binding, unreadable).
 */
export function tanstackPinDrift(dir: string): TanstackPinDrift[] | null {
  const binding = readJson(join(dir, "node_modules", "@decocms", "tanstack", "package.json"));
  const dev = binding?.devDependencies as Record<string, string> | undefined;
  if (!dev) return null;
  const drift: TanstackPinDrift[] = [];
  for (const name of TANSTACK_BOUND) {
    const want = semverTuple(dev[name]);
    const installedVersion = readJson(join(dir, "node_modules", name, "package.json"))?.version;
    const have = semverTuple(installedVersion);
    if (!want || !have) return null;
    if (older(have, want)) {
      drift.push({ name, installed: String(installedVersion), builtAgainst: want.join(".") });
    }
  }
  return drift;
}
