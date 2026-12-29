import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The judgement a model call or an agent runs on, read from `skills/<name>/` in this package
 * (#916): the code keeps the guarantees (tool schema, response validation, untrusted-data rule), the
 * skill keeps the instructions. For a model call, `name` is its `feature`.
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

/**
 * One `<!-- part: x -->` section of a SKILL.md, with its `{{name}}` slots filled. For the prompts
 * that interleave instructions with measured data: the code assembles the data and says where each
 * part goes (#916).
 *
 * Throws on an unknown or empty part, on a slot without a value, and on a value without a slot
 * (data the agent would silently never see). One pass over the skill's own text: a value is never
 * scanned, so slot syntax inside a page's content stays content.
 */
export function skillPart(
  name: string,
  part: string,
  slots: Record<string, string | number | undefined> = {},
): string {
  // [before, name, body, name, body, …]
  const chunks = skill(name).split(/^<!-- part: ([\w-]+) -->$/m);
  const at = chunks.findIndex((c, i) => i % 2 === 1 && c === part);
  // Only the blank lines around a part are layout: a part may start indented.
  const body = at < 0 ? "" : (chunks[at + 1] ?? "").replace(/^\n+|\n+$/g, "");
  if (!body) throw new Error(`skill part missing or empty: "${part}" in skills/${name}/SKILL.md`);
  const unused = new Set(Object.keys(slots));
  const text = body.replace(/\{\{(\w+)\}\}/g, (_, slot: string) => {
    const value = Object.hasOwn(slots, slot) ? slots[slot] : undefined;
    if (value === undefined)
      throw new Error(`skill slot not filled: {{${slot}}} in ${name}/${part}`);
    unused.delete(slot);
    return String(value);
  });
  if (unused.size) throw new Error(`no slot for ${[...unused].join(", ")} in ${name}/${part}`);
  return text;
}
