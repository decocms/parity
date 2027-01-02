/**
 * What every task used to open in the target repository, cut down by code once per commit (#908). In a real run of
 * about 171 tasks, five of the target's files were read 413 times, by up to 79 tasks each: its conventions, its
 * scripts, the files that register content blocks and its shared components. Each agent read them whole to learn the
 * same few things. This file copies and counts those things out of the commit the task starts from, and the brief
 * names it.
 *
 * What holds:
 *   - Only code writes it, from the files at one commit (`git ls-tree` / `git show`, never the working tree, which may
 *     be on another branch). Every line is copied or counted from the file it names. No model summarizes anything.
 *   - Made once per commit, under `briefs/repo/<sha>.md`: a later commit has its own file, and a file is never
 *     rewritten, so two tasks at one commit read the same bytes.
 *   - Bounded: each part has a budget and says what it left out. A part with nothing to show says so, in words: an
 *     empty part must not read as "this repository has none".
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getTarget } from "../migrate/targets/index.ts";

/** The commit's files and their text: `portingGit`'s, so no new call of `git` is made here. */
export interface RepoTree {
  files(sha: string): Promise<string[]>;
  show(sha: string, file: string): Promise<string | null>;
}

export interface RepoDigest {
  /** Absolute, under the migration's `.parity/`. */
  path: string;
  sha: string;
  /** The tracked file that serves `/__parity/bench` (skills/knowledge/parity/bench-harness.md); null = none. */
  benchRoute: string | null;
}

export const DIGEST_BOUNDS = {
  /** The whole file: about a tenth of the five files it stands for on a mid-size store. */
  total: 16_000,
  line: 200,
  conventionsPerFile: 2_500,
  scripts: 60,
  /** The names a registry lists, in one line. */
  keys: 1_500,
  components: 80,
  componentBytes: 64_000,
  propsPerComponent: 400,
};

/** Root files that hold a repository's own rules for whoever writes in it. */
const CONVENTIONS =
  /^(AGENTS|CLAUDE|CONTRIBUTING|CONVENTIONS)\.md$|^\.cursorrules$|^\.github\/copilot-instructions\.md$/i;
/** Registries of the targets parity knows, and the files the playbooks name, for a target that declares none. */
const REGISTRIES = [
  ".deco/index.ts",
  "src/views.ts",
  "src/sdk/deco/sections.ts",
  "src/components/index.tsx",
  "src/components/index.ts",
];
const COMPONENT = /^src\/components\/.+\.[jt]sx$/;
/** Sections are what gets ported, each by its own task; generated files, tests and stories are not what a port reuses. */
const NOT_SHARED = /\/sections\/|\.gen\.|\.test\.|\.spec\.|\.stories\.|\.d\.ts$/;
const BENCH = /(^|\/)__parity([./]|\/.*\/)bench/;
const BENCH_LINE = /^bench_route: (.+)$/m;

export const digestFile = (dir: string, sha: string) => join(dir, "briefs", "repo", `${sha}.md`);

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Lines up to `budget` characters, and one that says how many were left out. */
function within(lines: string[], budget: number, what: string): string[] {
  const out: string[] = [];
  let size = 0;
  for (const l of lines) {
    if (size + l.length + 1 > budget) break;
    out.push(l);
    size += l.length + 1;
  }
  const left = lines.length - out.length;
  return left ? [...out, `(${left} more ${what} left out: open the file)`] : out;
}

function gates(pkg: string | null): string[] {
  if (pkg === null) return ["No package.json at the root."];
  let json: { scripts?: Record<string, unknown>; packageManager?: unknown };
  try {
    json = JSON.parse(pkg);
  } catch {
    return ["package.json does not parse as JSON."];
  }
  const scripts = Object.entries(json.scripts ?? {}).filter(([, v]) => typeof v === "string");
  const pm = typeof json.packageManager === "string" ? json.packageManager : null;
  const lines = scripts
    .slice(0, DIGEST_BOUNDS.scripts)
    .map(([k, v]) => cut(`- ${k}: ${v}`, DIGEST_BOUNDS.line));
  return [
    `package.json: ${scripts.length} scripts${pm ? `, packageManager ${pm}` : ""}`,
    ...(scripts.length ? lines : ["(no scripts)"]),
    ...(scripts.length > DIGEST_BOUNDS.scripts
      ? [`(${scripts.length - DIGEST_BOUNDS.scripts} more scripts left out: open package.json)`]
      : []),
  ];
}

const LOCKS: Array<[string, string]> = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

/** Keys a registry lists, as it writes them: quoted keys (`"site/sections/Hero.tsx":`), else bare ones. */
export function registryKeys(text: string): string[] {
  const quoted = [...text.matchAll(/["']([^"'\n]+)["']\s*:/g)].map((m) => m[1] as string);
  if (quoted.length) return [...new Set(quoted)];
  const bare = [...text.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*(?::|,|$)/gm)].map(
    (m) => m[1] as string,
  );
  return [
    ...new Set(bare.filter((k) => !/^(import|export|const|let|var|from|default|return)$/.test(k))),
  ];
}

function registry(file: string, text: string): string[] {
  const keys = registryKeys(text);
  const lines = text.split("\n");
  const entry = keys[0] && lines.find((l) => l.includes(keys[0] as string));
  const imp = lines.find((l) => /^\s*import\b/.test(l));
  let names = "";
  let shown = 0;
  for (const k of keys) {
    if (names.length + k.length + 2 > DIGEST_BOUNDS.keys) break;
    names += `${shown ? ", " : ""}${k}`;
    shown++;
  }
  return [
    `### ${file} (${lines.length} lines, ${keys.length} keys)`,
    ...(imp ? [`its first import: \`${cut(imp.trim(), DIGEST_BOUNDS.line)}\``] : []),
    ...(entry
      ? [`its first entry: \`${cut(entry.trim(), DIGEST_BOUNDS.line)}\``]
      : ["no entry read"]),
    ...(keys.length
      ? [`keys: ${names}${keys.length > shown ? ` (and ${keys.length - shown} more)` : ""}`]
      : []),
  ];
}

function conventions(file: string, text: string): string[] {
  const rules = text
    .split("\n")
    .filter((l) => /^\s{0,3}(#{1,6}\s|[-*]\s|\d+[.)]\s)/.test(l))
    .map((l) => cut(l.trimEnd(), DIGEST_BOUNDS.line));
  return [
    `### ${file} (${text.split("\n").length} lines): its headings and list items, as written`,
    ...(rules.length
      ? within(rules, DIGEST_BOUNDS.conventionsPerFile, "lines")
      : ["(no heading or list item)"]),
  ];
}

/** `export`ed names of a module, as written. */
export function exportsOf(text: string): string[] {
  const names = [
    ...text.matchAll(
      /export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/g,
    ),
  ].map((m) => m[1] as string);
  for (const m of text.matchAll(/export\s*\{([^}]*)\}/g))
    for (const part of (m[1] as string).split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
    }
  const def = /export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/m.exec(text)?.[1];
  if (def && !/^(function|class|async)$/.test(def)) names.push(`default ${def}`);
  return [...new Set(names)];
}

/** The members of each `…Props` interface or object type, top level only, comments out. */
export function propsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(
    /(?:interface|type)\s+([A-Za-z_$][\w$]*Props)\b[^{=;]*(?:=\s*)?\{/g,
  )) {
    let depth = 1;
    let i = (m.index ?? 0) + m[0].length;
    const start = i;
    for (; i < text.length && depth; i++) {
      const c = text[i] as string;
      // The `>` of an arrow (`() => void`) closes nothing.
      if ("{([<".includes(c)) depth++;
      else if ("})]".includes(c) || (c === ">" && text[i - 1] !== "=")) depth--;
    }
    const body = text
      .slice(start, i - 1)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    const members: string[] = [];
    let level = 0;
    let cur = "";
    let prev = "";
    for (const c of body) {
      if ("{([<".includes(c)) level++;
      else if ("})]".includes(c) || (c === ">" && prev !== "=")) level--;
      prev = c;
      if (level === 0 && (c === ";" || c === "\n" || c === ",")) {
        if (cur.trim()) members.push(cur.trim().replace(/\s+/g, " "));
        cur = "";
      } else cur += c;
    }
    if (cur.trim()) members.push(cur.trim().replace(/\s+/g, " "));
    const named = members.filter((x) => /^(readonly\s+)?["']?[\w$-]+["']?\??\s*:/.test(x));
    out.push(`${m[1]} { ${named.map((x) => cut(x, 80)).join("; ")} }`);
  }
  return out;
}

async function components(tree: RepoTree, sha: string, files: string[]): Promise<string[]> {
  const all = files.filter((f) => COMPONENT.test(f) && !NOT_SHARED.test(f));
  if (!all.length)
    return ["No shared component: no file under src/components/ outside its sections/ folders."];
  const lines: string[] = [];
  for (const f of all.slice(0, DIGEST_BOUNDS.components)) {
    const text = await tree.show(sha, f);
    if (text === null) continue;
    if (text.length > DIGEST_BOUNDS.componentBytes) {
      lines.push(`- ${f}: not read (${text.length} characters)`);
      continue;
    }
    const names = exportsOf(text);
    const props = propsOf(text).join(" · ");
    lines.push(
      `- ${f}: ${names.length ? `exports ${names.join(", ")}` : "no export"}${props ? ` · ${cut(props, DIGEST_BOUNDS.propsPerComponent)}` : ""}`,
    );
  }
  return [
    `${all.length} files under src/components/ outside sections/${all.length > DIGEST_BOUNDS.components ? `, the first ${DIGEST_BOUNDS.components} read` : ""}:`,
    ...lines,
  ];
}

/**
 * The digest of `sha`, made now or read from the file an earlier task made. Throws when the commit cannot be read: the
 * caller says so in the brief (`digestLine`).
 */
export async function repoDigest(
  dir: string,
  tree: RepoTree,
  sha: string,
  o: { target?: string } = {},
): Promise<RepoDigest> {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`"${sha}" is not a full commit id`);
  const path = digestFile(dir, sha);
  if (existsSync(path)) {
    const bench = BENCH_LINE.exec(readFileSync(path, "utf8"))?.[1];
    return { path, sha, benchRoute: bench && bench !== "none" ? bench : null };
  }
  const files = await tree.files(sha);
  if (!files.length) throw new Error(`the commit ${sha.slice(0, 12)} lists no file`);
  const has = new Set(files);
  const bench = files.find((f) => BENCH.test(f)) ?? null;
  const locks = LOCKS.filter(([f]) => has.has(f)).map(([f, pm]) => `${pm} (${f})`);
  const target = o.target ? getTarget(o.target) : undefined;
  const regs = [...new Set([...(target?.landing?.registries ?? []), ...REGISTRIES])].filter((f) =>
    has.has(f),
  );
  const regLines: string[] = [];
  for (const f of regs) {
    const text = await tree.show(sha, f);
    if (text !== null) regLines.push(...registry(f, text));
  }
  const convLines: string[] = [];
  for (const f of files.filter((x) => CONVENTIONS.test(x))) {
    const text = await tree.show(sha, f);
    if (text !== null) convLines.push(...conventions(f, text));
  }
  const parts: Array<[string, string[], number]> = [
    [
      "Gates: the scripts they run",
      [
        `lockfile: ${locks.join(", ") || "none"}`,
        ...gates(has.has("package.json") ? await tree.show(sha, "package.json") : null),
      ],
      3_000,
    ],
    [
      "How content blocks are registered",
      regLines.length ? regLines : [`None of ${REGISTRIES.join(", ")} is in this commit.`],
      3_500,
    ],
    [
      "Conventions files",
      convLines.length
        ? convLines
        : ["No AGENTS.md, CLAUDE.md, CONTRIBUTING.md or CONVENTIONS.md at the root."],
      4_000,
    ],
    ["Shared components and their props", await components(tree, sha, files), 5_000],
  ];
  const text = [
    `# The target repository at ${sha}`,
    "",
    "Made by code from this commit, once: every line is copied or counted from the file it names, and no model wrote any of it. Paths are from the repository's root. Open a file for anything this leaves out, or when your branch changed it.",
    `bench_route: ${bench ?? "none"}`,
    ...parts.flatMap(([title, lines, budget]) => [
      "",
      `## ${title}`,
      ...within(lines, budget, "lines"),
    ]),
    "",
  ].join("\n");
  const body =
    text.length > DIGEST_BOUNDS.total
      ? `${text.slice(0, DIGEST_BOUNDS.total)}\n(cut at ${DIGEST_BOUNDS.total} characters)\n`
      : text;
  mkdirSync(join(path, ".."), { recursive: true });
  // Two tasks at one commit may make it together: each writes its own file and the rename keeps one whole.
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
  return { path, sha, benchRoute: bench };
}

/** The brief's line. A digest that could not be made says why, so its absence never reads as "nothing to know". */
export const digestLine = (d: RepoDigest | { error: string }): string =>
  "error" in d
    ? `repo_digest: not made (${cut(d.error, 200)}); open the repository's files yourself`
    : `repo_digest: ${d.path} (the target repository at ${d.sha.slice(0, 12)}, made by code: the scripts its gates run, how content blocks are registered, its conventions files, its shared components and their props. Read it before you open those files)`;

/** For a brief: the digest's line, or why there is none. Never throws. */
export async function digestFor(
  dir: string,
  tree: RepoTree,
  sha: string | null | undefined,
  target?: string,
): Promise<{ line: string; digest?: RepoDigest }> {
  if (!sha) return { line: digestLine({ error: "the commit the task starts from is not known" }) };
  try {
    const digest = await repoDigest(dir, tree, sha, { target });
    return { line: digestLine(digest), digest };
  } catch (e) {
    return { line: digestLine({ error: (e as Error).message }) };
  }
}
