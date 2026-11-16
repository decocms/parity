import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { EXPECTED_FILE } from "../../src/replay/outcome.ts";

export interface CorpusCase {
  name: string;
  dir: string;
  hasExpected: boolean;
}

/**
 * Finds `<root>/cases/<name>/` recordings. `errors` is what makes an empty or half-reviewed corpus
 * red: zero cases and a case without `expected.json` are errors, never a quiet "0 tests passed".
 * Separate from the suite so the floor can be proven against fixtures without the real corpus.
 */
export function discoverCases(root: string): { cases: CorpusCase[]; errors: string[] } {
  const casesDir = join(root, "cases");
  if (!existsSync(casesDir) || !statSync(casesDir).isDirectory()) {
    return { cases: [], errors: [`${casesDir} does not exist (expected <corpus>/cases/<name>/)`] };
  }
  const cases = readdirSync(casesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => ({
      name: e.name,
      dir: join(casesDir, e.name),
      hasExpected: existsSync(join(casesDir, e.name, EXPECTED_FILE)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const errors: string[] = [];
  if (cases.length === 0) errors.push(`${casesDir} holds no cases`);
  for (const c of cases) {
    if (!c.hasExpected)
      errors.push(
        `case ${c.name} has no ${EXPECTED_FILE}: an unreviewed case is not a passing case`,
      );
  }
  return { cases, errors };
}
