/**
 * The shared memory the migrations already have: `skills/knowledge/INDEX.md`,
 * one table row per reference file (`| path | when to load |`). `parity learn`
 * reads it to decide whether a recurring failure was already covered.
 */
import { overlap, tokenSet } from "./text.ts";

export interface KnowledgeEntry {
  path: string;
  /** The `##` section the row sits under (TanStack, VTEX, Performance…). */
  section: string;
  when: string;
  tokens: Set<string>;
}

export function parseKnowledgeIndex(md: string): KnowledgeEntry[] {
  const out: KnowledgeEntry[] = [];
  let section = "";
  for (const line of md.split("\n")) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      section = h[1] as string;
      continue;
    }
    const row = line.match(/^\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|\s*$/);
    if (!row) continue;
    const path = row[1] as string;
    const when = row[2] as string;
    const name = path.split("/").slice(-2).join(" ").replace(/\.md$/, "");
    out.push({ path, section, when, tokens: tokenSet(`${name} ${when}`) });
  }
  return out;
}

export interface Coverage {
  entry: KnowledgeEntry;
  /** Shared content words between the failure and the entry's path + "when" text. */
  shared: number;
  score: number;
}

/**
 * The entry that best covers a failure, or null. Covered means at least two
 * content words in common AND they are a fair share of the failure's words, so
 * one generic word ("cache", "page") never makes a match on its own.
 */
export function bestCoverage(
  failure: Set<string>,
  entries: KnowledgeEntry[],
  minShared = 2,
  minScore = 0.4,
): Coverage | null {
  let best: Coverage | null = null;
  for (const entry of entries) {
    const shared = overlap(failure, entry.tokens);
    if (shared < minShared) continue;
    const score = shared / Math.max(1, Math.min(failure.size, 8));
    if (score < minScore) continue;
    if (!best || score > best.score || (score === best.score && shared > best.shared))
      best = { entry, shared, score };
  }
  return best;
}

/** The knowledge section whose rows share the most words with a text — where a new file belongs. */
export function bestSection(text: Set<string>, entries: KnowledgeEntry[]): string | null {
  const bySection = new Map<string, number>();
  for (const e of entries)
    bySection.set(e.section, (bySection.get(e.section) ?? 0) + overlap(text, e.tokens));
  let best: string | null = null;
  let n = 0;
  for (const [s, v] of bySection)
    if (v > n) {
      best = s;
      n = v;
    }
  return best;
}

/** `skills/knowledge/<dir>/` for a section: the directory most of its rows live in. */
export function sectionDir(section: string | null, entries: KnowledgeEntry[]): string {
  const counts = new Map<string, number>();
  for (const e of entries) {
    if (e.section !== section) continue;
    const dir = e.path.split("/").slice(0, -1).join("/");
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : "skills/knowledge/known-issues";
}
