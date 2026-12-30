#!/usr/bin/env bun
/**
 * check-license.ts — fails when something this repo publishes does not carry its license.
 *
 * Every merge to `main` publishes, and a published version keeps its license for good: one release
 * with the wrong field cannot be taken back. Runs in CI and again before the first `npm publish`.
 *
 * Usage: bun run scripts/check-license.ts [root]
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dir, "..");
const LICENSE = "PolyForm-Noncommercial-1.0.0";
/** parity and catalog. A scan that finds fewer looked in the wrong place, and is not a pass. */
const MIN_PACKAGES = 2;

const read = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : "");
const dirs = existsSync(join(root, "packages")) ? readdirSync(join(root, "packages")) : [];
const published = dirs
  .map((d) => `packages/${d}`)
  .filter((d) => existsSync(join(root, d, "package.json")))
  .map((dir) => ({ dir, pkg: JSON.parse(read(`${dir}/package.json`)) }))
  .filter(({ pkg }) => !pkg.private);

if (published.length < MIN_PACKAGES) {
  console.error(`found ${published.length} published package(s) under ${root}, expected at least ${MIN_PACKAGES}: nothing was checked`);
  process.exit(1);
}

const problems: string[] = [];
if (!read("LICENSE").includes("# PolyForm Noncommercial License 1.0.0")) problems.push("LICENSE is not PolyForm Noncommercial 1.0.0");
if (!/^Required Notice: /m.test(read("LICENSE"))) problems.push("LICENSE has no `Required Notice:` line");
if (!read("NOTICE").includes("MIT License")) problems.push("NOTICE lost the MIT notice of the earlier code");
if (JSON.parse(read(".claude-plugin/plugin.json") || "{}").license !== LICENSE) problems.push(`.claude-plugin/plugin.json: license is not ${LICENSE}`);
for (const { dir, pkg } of published) {
  if (pkg.license !== LICENSE) problems.push(`${dir}/package.json: license is ${pkg.license}, not ${LICENSE}`);
  for (const f of ["LICENSE", "NOTICE"]) {
    if (read(`${dir}/${f}`) !== read(f)) problems.push(`${dir}/${f} differs from the one at the root`);
    if (!pkg.files?.includes(f)) problems.push(`${dir}/package.json: "files" does not ship ${f}`);
  }
}

if (problems.length) {
  for (const p of problems) console.error(`  ✖ ${p}`);
  process.exit(1);
}
console.log(`license ok — ${published.map(({ pkg }) => pkg.name).join(", ")} and the plugin carry ${LICENSE}`);
