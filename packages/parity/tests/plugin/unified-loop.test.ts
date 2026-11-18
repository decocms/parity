import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const SOURCES = ["measurement", "hunt", "perf regression", "benchmark", "perf optimization", "qa-sweep", "source-drift"];

describe("one loop: the post-loop phases are finding sources of `parity`", () => {
  const skill = read("skills/migration-orchestrator/SKILL.md");
  const parity = read("skills/migration-orchestrator/phases/parity.md");

  it("the router table maps no retired phase to a file of its own", () => {
    const table = skill.split("\n").filter((l) => l.startsWith("| `"));
    expect(table.length).toBeGreaterThan(5); // a floor: the table was found
    for (const retired of ["performance", "benchmark", "qa-sweep", "source-drift"])
      expect(table.filter((l) => l.split("|")[1]?.includes(`\`${retired}\``))).toEqual([]);
  });

  it("every source has a section in phases/parity.md and the round-summary carries `sources`", () => {
    for (const s of SOURCES) expect(parity).toContain(`### Source: ${s}`);
    expect(parity).toContain("source-run");
    expect(parity).toContain('"sources":[{"id":');
  });
});
