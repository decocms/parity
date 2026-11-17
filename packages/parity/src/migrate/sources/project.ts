import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Source project reader — what a source repo actually contains.
 *
 * The `Source` registry's `inventory()` returns component NAMES: `{name, file,
 * role, scope}` and some free-form notes. That is the whole of what a source
 * repo contributed to a migration. The implementation, the exported `Props`
 * interface that IS the CMS schema, the import graph, the design-token config
 * and the published CMS content were all on disk and none of them were read, so
 * a porter with a source repo one directory away still worked from a screenshot
 * and a 35-key computed-style subset.
 *
 * What this deliberately does NOT do is parse TypeScript. It locates and
 * surfaces: which file defines a component, which local files that file pulls
 * in, the verbatim text of its exported `Props` block, where the token config
 * lives, and what the CMS has published per page. The porter has Read and Grep
 * and is much better at reading code than a regex is; its problem was never
 * capability, it was not being told the files exist.
 */

/** Cap per extracted `Props` block. A schema past this is a smell, not a schema. */
export const MAX_PROPS_CHARS = 4_000;
/** Cap on recorded pages, so a 1200-decofile repo does not produce a 20MB artifact. */
export const MAX_PAGES = 60;
/** Cap on sections recorded per page. */
export const MAX_SECTIONS_PER_PAGE = 40;

export interface SourceComponentDetail {
  /** Repo-relative path of the file that defines it. */
  file: string;
  /**
   * Verbatim text of the exported `Props` interface / type, when the file has
   * one. On deco this is the CMS schema, so it is what the target's schema
   * should be TRANSLATED from rather than redesigned.
   */
  propsBlock: string | null;
  /** True when `propsBlock` was cut at the cap. */
  propsTruncated: boolean;
  /** Repo-relative paths of local modules this file imports, resolved where possible. */
  imports: string[];
  /** Bare specifiers that are not local (framework and package imports). */
  externalImports: string[];
}

export interface SourcePageComposition {
  /** The route the CMS entry publishes at. */
  path: string;
  name: string;
  /** Decofile-relative name, so a human can open it. */
  file: string;
  sections: Array<{ type: string; propKeys: string[] }>;
  sectionsTruncated: boolean;
}

export interface SourceProject {
  /** Per-component detail, keyed by the component name used in the inventory. */
  components: Record<string, SourceComponentDetail>;
  /** Repo-relative paths of the real design-token sources, best first. */
  tokenFiles: string[];
  /** Published CMS content: which sections each page composes, with their prop keys. */
  pages: SourcePageComposition[];
  /** Counts before any cap was applied, so a truncated read cannot read as complete. */
  totals: { components: number; pages: number };
  notes: string[];
}

/**
 * Extract the exported `Props` interface or type alias, verbatim.
 *
 * Brace-counted rather than regex-matched to the closing brace: a schema with a
 * nested object literal (which every non-trivial deco section has) ends at the
 * first `}` for a regex and produces a truncated block that looks complete.
 */
export function extractPropsBlock(source: string): { block: string | null; truncated: boolean } {
  const m = /export\s+(?:interface|type)\s+Props\b/.exec(source);
  if (!m) return { block: null, truncated: false };
  const start = m.index;
  const open = source.indexOf("{", start);
  if (open === -1) return { block: null, truncated: false };

  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const block = source.slice(start, i + 1);
        return block.length > MAX_PROPS_CHARS
          ? { block: block.slice(0, MAX_PROPS_CHARS), truncated: true }
          : { block, truncated: false };
      }
    }
  }
  // Unbalanced braces — return what there is rather than nothing, flagged.
  const rest = source.slice(start, start + MAX_PROPS_CHARS);
  return { block: rest, truncated: true };
}

/** Local-module prefixes used by deco/Fresh repos, mapped to a repo-relative root. */
const LOCAL_PREFIXES: Array<[RegExp, string]> = [
  [/^\$store\//, ""],
  [/^site\//, ""],
  [/^\$live\//, ""],
];

/**
 * Split a file's imports into local (worth following) and external (framework
 * and package specifiers, which the target replaces rather than ports).
 */
export function classifyImports(
  source: string,
  fromFile: string,
): { imports: string[]; externalImports: string[] } {
  const specs = new Set<string>();
  for (const re of [/from\s+["']([^"']+)["']/g, /import\s+["']([^"']+)["']/g]) {
    for (const m of source.matchAll(re)) if (m[1]) specs.add(m[1]);
  }

  const dir = fromFile.includes("/") ? fromFile.slice(0, fromFile.lastIndexOf("/")) : "";
  const imports = new Set<string>();
  const external = new Set<string>();

  for (const spec of specs) {
    if (spec.startsWith("./") || spec.startsWith("../")) {
      // Normalize the relative path against the importing file's directory, so
      // the result is a repo-relative path a porter can open directly.
      const parts = [...dir.split("/").filter(Boolean), ...spec.split("/")];
      const stack: string[] = [];
      for (const part of parts) {
        if (part === "." || part === "") continue;
        if (part === "..") stack.pop();
        else stack.push(part);
      }
      imports.add(stack.join("/"));
      continue;
    }
    const local = LOCAL_PREFIXES.find(([re]) => re.test(spec));
    if (local) {
      imports.add(spec.replace(local[0], local[1]));
      continue;
    }
    external.add(spec);
  }

  return {
    imports: [...imports].sort(),
    externalImports: [...external].sort(),
  };
}

function readComponentDetail(repoDir: string, file: string): SourceComponentDetail | null {
  const abs = join(repoDir, file);
  let source: string;
  try {
    source = readFileSync(abs, "utf8");
  } catch {
    return null;
  }
  const props = extractPropsBlock(source);
  const { imports, externalImports } = classifyImports(source, file);
  return {
    file,
    propsBlock: props.block,
    propsTruncated: props.truncated,
    imports,
    externalImports,
  };
}

/** Token config files, best first — the REAL token set, not one elected from a screenshot. */
const TOKEN_CANDIDATES = [
  "tailwind.config.ts",
  "tailwind.config.js",
  "tailwind.css",
  "static/tailwind.css",
  "styles/configs/typography.json",
  "styles/configs/color.json",
];

export function findTokenFiles(repoDir: string): string[] {
  return TOKEN_CANDIDATES.filter((f) => existsSync(join(repoDir, f)));
}

/**
 * Read the published page compositions out of a deco decofile directory.
 *
 * This is the answer to "bring the content with it": the decofiles ARE the CMS,
 * on disk, and they carry both the section order per route and the real prop
 * values the merchant typed. A migration that ignores them ships a target with
 * working routes and empty pages — which on FastStore is the most common real
 * end state.
 */
export function readDecoPages(repoDir: string): {
  pages: SourcePageComposition[];
  total: number;
} {
  const blocksDir = join(repoDir, ".deco", "blocks");
  if (!existsSync(blocksDir)) return { pages: [], total: 0 };

  let files: string[];
  try {
    files = readdirSync(blocksDir).filter((f) => f.startsWith("pages-") && f.endsWith(".json"));
  } catch {
    return { pages: [], total: 0 };
  }

  const pages: SourcePageComposition[] = [];
  for (const file of files.sort()) {
    if (pages.length >= MAX_PAGES) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(blocksDir, file), "utf8"));
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const entry = parsed as {
      path?: unknown;
      name?: unknown;
      sections?: unknown;
    };
    if (typeof entry.path !== "string" || !Array.isArray(entry.sections)) continue;

    const sections: SourcePageComposition["sections"] = [];
    for (const raw of entry.sections) {
      if (sections.length >= MAX_SECTIONS_PER_PAGE) break;
      if (typeof raw !== "object" || raw === null) continue;
      const sec = raw as Record<string, unknown>;
      const type = typeof sec.__resolveType === "string" ? sec.__resolveType : "(unknown)";
      // Prop KEYS, not values: the values are the client's content and can be
      // megabytes. A porter needs to know which fields exist so the translated
      // schema has somewhere to put them; the values move via `parity cms`.
      const propKeys = Object.keys(sec).filter((k) => k !== "__resolveType");
      sections.push({ type, propKeys });
    }

    pages.push({
      path: entry.path,
      name: typeof entry.name === "string" ? entry.name : entry.path,
      file: `.deco/blocks/${file}`,
      sections,
      sectionsTruncated: entry.sections.length > sections.length,
    });
  }

  return { pages, total: files.length };
}

/**
 * Read everything a source repo offers beyond a list of names.
 *
 * `components` is the inventory already produced by the `Source` — this adds
 * detail per entry rather than rediscovering them, so the two can never
 * disagree about what exists.
 */
export function readSourceProject(
  repoDir: string,
  components: Array<{ name: string; file: string | null }>,
): SourceProject {
  const detail: Record<string, SourceComponentDetail> = {};
  for (const c of components) {
    if (!c.file) continue;
    const d = readComponentDetail(repoDir, c.file);
    if (d) detail[c.name] = d;
  }

  const tokenFiles = findTokenFiles(repoDir);
  const { pages, total: pageTotal } = readDecoPages(repoDir);

  const notes: string[] = [];
  if (tokenFiles.length > 0) {
    notes.push(
      `Design tokens live in ${tokenFiles.join(", ")} — translate these rather than the theme elected from the capture.`,
    );
  }
  if (pageTotal > 0) {
    notes.push(
      `${pageTotal} published CMS page(s) on disk under .deco/blocks/. Each one's section order and prop keys are recorded here; the prop VALUES move with \`parity cms\`.`,
    );
  }
  if (pageTotal > pages.length) {
    notes.push(`Only the first ${pages.length} pages are recorded (cap) — absence here is not proof.`);
  }
  const withProps = Object.values(detail).filter((d) => d.propsBlock).length;
  if (withProps > 0) {
    notes.push(
      `${withProps} component(s) export a Props interface. That IS the CMS schema — translate it, do not redesign it.`,
    );
  }

  return {
    components: detail,
    tokenFiles,
    pages,
    totals: { components: Object.keys(detail).length, pages: pageTotal },
    notes,
  };
}
