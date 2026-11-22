/**
 * Text normalisation shared by the failure clustering and the knowledge match.
 * Deterministic and dependency-free: two signals that say the same thing with
 * different paths, ids, numbers or quoting must reduce to the same token set.
 */

const STOP = new Set(
  (
    "the a an and or of to in on for at by with from into onto is are was were be been being it its this that these those " +
    "not no but as if then than so do does did done has have had can could would should will may might must " +
    "after before when while where which who what why how all any each some more most other only own same such " +
    "too very just also there their them they we you our your his her he she i me my " +
    "o os as um uma uns umas de do da dos das em no na nos nas por para pra com sem que se nao não e ou ao aos " +
    "é foi ser está esta isso isto esse essa mais menos já ja ainda quando onde como porque"
  ).split(" "),
);

/** Lowercased content words, with paths, urls, numbers and ids folded away. */
function tokens(text: string): string[] {
  const t = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(?:^|\s)[./~]?[\w.-]*\/[\w./-]+/g, " ") // paths
    .replace(/\b[0-9a-f]{7,}\b/g, " ") // hashes, ids
    .replace(/\d+(?:\.\d+)?(?:px|ms|s|kb|mb|%)?/g, " ")
    .replace(/[^\p{L}\s-]+/gu, " ");
  const out: string[] = [];
  for (const raw of t.split(/[\s-]+/)) {
    const w = stem(raw);
    if (w.length < 3 || STOP.has(w)) continue;
    out.push(w);
  }
  return out;
}

/** Light plural/inflection fold so "selectors"/"selector", "mismatched"/"mismatch" meet. */
function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export const tokenSet = (text: string) => new Set(tokens(text));

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

/** A file name from a signal: its first content words as written (unstemmed). */
export function slug(text: string, max = 48): string {
  const words = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
  const s = words.slice(0, 6).join("-");
  return (s || "untitled").slice(0, max).replace(/-+$/, "");
}
