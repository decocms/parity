import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ParityIgnore } from "../../src/types/schema.ts";

// tests/ignore -> tests -> packages/parity
const pkgRoot = resolve(__dirname, "..", "..");
const srcRoot = join(pkgRoot, "src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

/**
 * #306: `ignoreSelectorsVisual` and `toleratedDomDrift` were declared in this schema, and one of
 * them documented in `docs/config.md` as the way to keep a rotating banner out of the visual diff
 * — while nothing anywhere read either one. Setting them produced silence, not suppression: no
 * error, no warning, nothing to suggest the config had been ignored. That is worse than not
 * offering the option, because the only way to find out is to burn a debugging session.
 *
 * This guards the class rather than those two keys: declaring a config key the code never reads is
 * now a failing test, not a discovery six months later.
 */
describe("every .parityignore key is consumed by something (#306)", () => {
  const keys = Object.keys(ParityIgnore.shape);

  // The schema declares them and a couple of commands build a literal with every key set to its
  // empty value; neither is consumption, so both are excluded from the search.
  const DECLARATION_ONLY = new Set([join(srcRoot, "types", "schema.ts")]);

  const haystack = sourceFiles(srcRoot)
    .filter((f) => !DECLARATION_ONLY.has(f))
    .map((f) => ({ file: f, text: readFileSync(f, "utf8") }));

  it("finds at least one key to check (guards against the schema moving out from under this test)", () => {
    expect(keys.length).toBeGreaterThan(0);
  });

  for (const key of keys) {
    it(`\`${key}\` is read somewhere in src/`, () => {
      // A read looks like `ctx.ignore.<key>` / `ignore.<key>` / destructuring — anything but the
      // `<key>: []` shape an empty initializer uses.
      const initializerOnly = new RegExp(`${key}\\s*:\\s*(\\[\\s*\\]|\\{\\s*\\})`);
      const consumers = haystack.filter(({ text }) => {
        if (!text.includes(key)) return false;
        const mentions = text.split("\n").filter((line) => line.includes(key));
        return mentions.some((line) => !initializerOnly.test(line));
      });
      expect(
        consumers.map((c) => c.file.replace(`${pkgRoot}/`, "")),
        `${key} is declared in ParityIgnore but nothing in src/ reads it — implement it or remove it (#306)`,
      ).not.toHaveLength(0);
    });
  }
});
