import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Content hash kept in the manifest: 12 hex chars of sha1 over the JSON. */
export const hash = (v: unknown) =>
  createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 12);

/**
 * Nuvemshop slugifies handles itself (accents dropped, runs of separators collapsed), so every
 * handle is normalised the same way up front — otherwise a lookup by handle misses what it created.
 */
export const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Everything a run writes lives under `.parity/catalog/` of the working directory. */
export const catalogRoot = (cwd = process.cwd()) => join(cwd, ".parity", "catalog");
export const runDir = (run: string, cwd?: string) => join(catalogRoot(cwd), run);

export function write(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`);
}
export const writeJsonl = (file: string, rows: unknown[]) =>
  write(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
export const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
export const readJsonl = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T)
    : [];
export function append(file: string, row: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(row)}\n`);
}
