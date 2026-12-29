import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The judgement a model call runs on, read from `skills/<name>/` in this package (#916): the code
 * keeps the guarantees (tool schema, response validation, untrusted-data rule), the skill keeps the
 * instructions. `name` is the call's `feature`.
 *
 * Throws when the file is missing or empty. A model with no instructions still answers, so a silent
 * fallback would read as a result.
 */
export function skill(name: string, file = "SKILL.md"): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // `dist/cli.js` is one level below the package root, `src/llm/` is two.
  const path = ["..", "../.."].map((up) => join(here, up, "skills", name, file)).find(existsSync);
  if (!path)
    throw new Error(`skill file not found: skills/${name}/${file} — reinstall @decocms/parity`);
  const text = readFileSync(path, "utf8")
    .replace(/\r\n/g, "\n")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .trim();
  if (!text) throw new Error(`skill file is empty: ${path}`);
  return text;
}
