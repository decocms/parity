import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const agentsDir = resolve(__dirname, "..", "..", "..", "..", "agents");
const files = readdirSync(agentsDir).filter((f) => f.endsWith(".md"));

// A dated id (claude-haiku-4-5-20251001) freezes an agent on one model forever; an alias follows the
// current family. `runner` stayed on Haiku 4.5 for weeks that way (#821 moved it to `haiku`).
describe("agents pin a model alias, never a dated id", () => {
  it("scans the agents (floor)", () => {
    expect(files.length).toBeGreaterThan(15);
  });
  it.each(files)("%s", (f) => {
    const m = /^model:\s*(\S+)\s*$/m.exec(readFileSync(resolve(agentsDir, f), "utf8"));
    expect(m, "front-matter model").toBeTruthy();
    expect(["sonnet", "haiku", "opus", "inherit"]).toContain(m?.[1]);
  });
});
