/**
 * Two ports that each register a section on a target's registry file (#1078): both add an import and an entry at the
 * end of the same list, so git sees two changes on one spot and refuses. Each side only ADDED lines there, so both
 * are kept. Pure: `porting-git.ts` reads the three texts and where git's own diff put each side's additions.
 */

/** Lines a side added after base line `after` (1-based; 0 = before the first), as `git diff -U0` places them. */
export interface Insertion {
  after: number;
  lines: string[];
}

/** A text's lines, and whether it ends in a newline: what `git diff` numbers. */
export const linesOf = (text: string): string[] =>
  text === "" ? [] : text.replace(/\n$/, "").split("\n");

/**
 * Where a side's `git diff -U0` hunks add lines, from its own text; null = a hunk changes or removes a base line, so
 * the side did more than add, and the union would drop that change.
 */
export function insertionsOf(diff: string, side: string[]): Insertion[] | null {
  const out: Insertion[] = [];
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    if (m[2] !== "0") return null;
    const from = Number(m[3]) - 1;
    out.push({ after: Number(m[1]), lines: side.slice(from, from + Number(m[4] ?? 1)) });
  }
  return out;
}

/**
 * A line that is a whole item of a list on its own: one import, or one `"key": value` entry whose brackets close on
 * the line. Only such a line is told apart by its key: a line inside a multi-line entry (`},`, `title: x,`) can be
 * the same in two different entries, and dropping one breaks the other.
 */
function keysOf(line: string): string[] {
  const imp = /^\s*import\s+(?:type\s+)?(.+?)\s+from\s+["'][^"']+["'];?\s*$/.exec(line);
  if (imp?.[1])
    return imp[1]
      .replace(/[{}]/g, ",")
      .split(",")
      .map((p) => p.trim().replace(/^type\s+/, ""))
      .filter(Boolean)
      .map((p) => `import ${p.split(/\s+as\s+/).at(-1)}`);
  const entry = /^\s*(["'])([^"']+)\1\s*:/.exec(line);
  if (!entry) return [];
  const count = (re: RegExp) => line.match(re)?.length ?? 0;
  const closed =
    count(/\(/g) === count(/\)/g) && count(/\{/g) === count(/\}/g) && count(/\[/g) === count(/\]/g);
  return closed ? [`entry ${entry[2]}`] : [];
}
const same = (a: string, b: string) => a.replace(/[,;\s]+$/, "") === b.replace(/[,;\s]+$/, "");

/**
 * The base with both sides' additions, ours first where both added at one spot; null = they cannot both stand: the
 * same import or key added with two different lines. The same item added by both is kept once.
 */
export function unionOfAdditions(
  base: string[],
  ours: Insertion[],
  theirs: Insertion[],
): string[] | null {
  const mine = new Map<string, string>();
  for (const line of ours.flatMap((i) => i.lines)) for (const k of keysOf(line)) mine.set(k, line);
  const block = (i: Insertion) => i.lines.join("\n");
  const kept: Insertion[] = [];
  for (const i of theirs) {
    // A multi-line addition ours made too, as it is: one copy.
    if (ours.some((o) => block(o) === block(i))) continue;
    const lines: string[] = [];
    for (const line of i.lines) {
      const keys = keysOf(line);
      const known = keys.filter((k) => mine.has(k));
      if (!known.length) {
        lines.push(line);
        continue;
      }
      if (known.some((k) => !same(mine.get(k) as string, line))) return null;
    }
    if (lines.length) kept.push({ after: i.after, lines });
  }
  const at = (list: Insertion[], n: number) =>
    list.filter((i) => i.after === n).flatMap((i) => i.lines);
  const out: string[] = [];
  for (let n = 0; n <= base.length; n++) {
    out.push(...at(ours, n), ...at(kept, n));
    if (n < base.length) out.push(base[n] as string);
  }
  return out;
}
