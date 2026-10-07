import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import chalk from "chalk";

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".faststore", "dist", "build"]);
const MODULE_RE = /\.module\.(scss|sass|css)$/;
const COMPONENT_RE = /\.(tsx|jsx|ts|js)$/;

export interface CssModuleFinding {
  file: string;
  line: number;
  className: string;
  module: string;
}

export interface CssModuleScan {
  modules: number;
  components: number;
  findings: CssModuleFinding[];
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), out);
    } else out.push(join(dir, e.name));
  }
  return out;
}

/** Class names a stylesheet declares. `url(x.png)` and comments are dropped first
 *  so `.png` and prose in a comment are not read as classes. */
export function declaredClasses(css: string): Set<string> {
  const clean = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/url\([^)]*\)/g, "");
  return new Set([...clean.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map((m) => m[1] as string));
}

/**
 * A CSS Module class passed as a literal string never matches the hashed name, so
 * the rule silently does nothing — it type-checks, lints and builds. The check is
 * one-sided on purpose: a literal that names a class declared in the component's
 * OWN module is a bug, while one that names no local class is a global utility
 * (`layout__content`) and stays quiet. `styles["x"]` is the correct form and is not
 * flagged.
 */
export function scanCssModules(root: string): CssModuleScan {
  const files = walk(root);
  const components = files.filter((f) => COMPONENT_RE.test(f) && !MODULE_RE.test(f));
  const scan: CssModuleScan = { modules: 0, components: 0, findings: [] };
  const seen = new Set<string>();

  for (const mod of files.filter((f) => MODULE_RE.test(f))) {
    scan.modules++;
    const classes = declaredClasses(readFileSync(mod, "utf8"));
    const modName = basename(mod);
    for (const file of components.filter((c) => dirname(c) === dirname(mod))) {
      const src = readFileSync(file, "utf8");
      const imp = src.match(
        new RegExp(`import\\s+(\\w+)\\s+from\\s+["'][^"']*${modName.replace(/\./g, "\\.")}["']`),
      );
      if (!imp) continue;
      if (!seen.has(file)) scan.components++;
      seen.add(file);
      for (const lit of src.matchAll(/(["'])([^"'\n]+)\1/g)) {
        const at = lit.index ?? 0;
        const before = src.slice(0, at);
        if (before.endsWith(`${imp[1]}[`)) continue;
        // First argument of a call: the usual `classNames` helper resolves it
        // against `styles` itself, so a literal there is correct.
        if (/\(\s*$/.test(before)) continue;
        for (const token of (lit[2] as string).split(/\s+/)) {
          if (!classes.has(token)) continue;
          scan.findings.push({
            file,
            line: before.split("\n").length,
            className: token,
            module: modName,
          });
        }
      }
    }
  }
  return scan;
}

/** Exit 0 clean · 1 findings · 2 nothing scanned (an empty scan is not a pass). */
export function cssModulesCommand(opts: { dir: string; json?: boolean }): number {
  const scan = scanCssModules(resolve(opts.dir));
  if (opts.json) console.log(JSON.stringify(scan));
  else {
    for (const f of scan.findings)
      console.log(
        `${chalk.red("✗")} ${f.file}:${f.line}  "${f.className}" is declared in ${f.module} — use styles["${f.className}"]`,
      );
    console.log(
      chalk.dim(
        `${scan.modules} modules, ${scan.components} components, ${scan.findings.length} dead literals`,
      ),
    );
  }
  if (scan.components === 0) {
    if (!opts.json)
      console.error(chalk.yellow("nothing scanned — no component imports a CSS module here"));
    return 2;
  }
  return scan.findings.length > 0 ? 1 : 0;
}
