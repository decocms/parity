import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const hash = (v: unknown) =>
  createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 12);

/** Everything lives under `.parity/catalog/` of the directory the command runs in (the target repo). */
export const catalogRoot = () => join(".parity", "catalog");
export const runDir = (run: string) => join(catalogRoot(), run);
export const cacheDir = (name: string) => join(catalogRoot(), "cache", name);

export function write(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2),
  );
}
export const writeJsonl = (file: string, rows: unknown[]) =>
  write(file, rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "");
export const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));
export const readJsonl = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
export const append = (file: string, row: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(row)}\n`);
};

/** URL-safe slug: accents out, runs of anything else → one hyphen. Nuvemshop slugifies handles the same way. */
export const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Runs `fn` over `items` with at most `n` in flight, keeping input order in the result. */
export async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, n) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export const countBy = <T>(rows: T[], key: (r: T) => string) =>
  rows.reduce((a: Record<string, number>, r) => {
    const k = key(r);
    a[k] = (a[k] ?? 0) + 1;
    return a;
  }, {});
