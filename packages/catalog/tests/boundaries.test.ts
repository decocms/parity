import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Sources, targets and sinks are independent: a module may import `model.ts`, `modules.ts` and
 * `engine/*`, never another module. This is what keeps a new target a one-directory change.
 */
const SRC = resolve(__dirname, "../src");
const KINDS = ["sources", "targets", "sinks"];

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });

/** "sources/vtex" for any file inside that module, undefined for shared code. */
const moduleOf = (file: string) => {
  const [kind, name] = relative(SRC, file).split("/");
  return KINDS.includes(kind!) && name && !name.endsWith(".ts") ? `${kind}/${name}` : undefined;
};

const modules = KINDS.flatMap((k) =>
  readdirSync(join(SRC, k))
    .filter((n) => statSync(join(SRC, k, n)).isDirectory())
    .map((n) => `${k}/${n}`),
);

describe("module boundaries", () => {
  it("finds the modules (an empty scan is not a pass)", () => {
    expect(modules.length).toBeGreaterThanOrEqual(3);
    expect(modules).toEqual(expect.arrayContaining(["sources/vtex", "targets/nuvemshop", "sinks/deco-tanstack"]));
  });

  const scanned = modules.flatMap((m) => files(join(SRC, m)));
  it("scans every module file", () => {
    expect(scanned.length).toBeGreaterThanOrEqual(modules.length);
  });

  it.each(scanned.map((f) => [relative(SRC, f), f]))("%s imports no other module", (_, file) => {
    const own = moduleOf(file);
    const imports = [...readFileSync(file, "utf8").matchAll(/from\s+["'](\.[^"']+)["']/g)].map((m) =>
      resolve(dirname(file), m[1]!),
    );
    const foreign = imports.map(moduleOf).filter((m) => m && m !== own);
    expect(foreign).toEqual([]);
    // nor the registry or the CLI wiring, which know every module
    expect(imports.filter((i) => /\/(registry|register|cli|index)\.ts$/.test(i) && i.startsWith(SRC) && !moduleOf(i))).toEqual(
      [],
    );
  });
});
