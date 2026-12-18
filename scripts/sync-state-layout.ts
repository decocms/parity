// Renders the two files that must agree with the layout registry
// (packages/parity/src/migrate/state-layout.ts):
//   hooks/lib/state-layout.json                       — what the plugin's write guard reads
//   skills/migration-orchestrator/state-layout.md     — the orchestrator's "one home per datum" table
//
// `bun run sync-state-layout` writes them; `--check` (CI, and tests/plugin/state-layout.test.ts) exits 1
// when either has drifted, so the registry, the guard and the skill cannot disagree.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { layoutJson, renderLayoutTable } from "../packages/parity/src/migrate/state-layout.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outputs: [string, string][] = [
  ["hooks/lib/state-layout.json", `${JSON.stringify(layoutJson(), null, 2)}\n`],
  ["skills/migration-orchestrator/state-layout.md", renderLayoutTable()],
];

const check = process.argv.includes("--check");
let drift = 0;
for (const [rel, want] of outputs) {
  const path = join(root, rel);
  let have = "";
  try {
    have = readFileSync(path, "utf8");
  } catch {
    /* missing counts as drift */
  }
  if (have === want) continue;
  if (check) {
    console.error(`state-layout: ${rel} is out of date — run \`bun run sync-state-layout\``);
    drift++;
  } else {
    writeFileSync(path, want, "utf8");
    console.log(`wrote ${rel}`);
  }
}
if (check) {
  if (drift) process.exit(1);
  console.log(`state-layout ok — ${outputs.length} generated files match the registry`);
}
