import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

describe("milestone ordering is written down where the work is ordered", () => {
  it("the triager's stage default is the orchestrator's (pages), not a second one", () => {
    expect(read("agents/triager.md")).toMatch(/default "pages"/);
    expect(read("skills/migration-orchestrator/SKILL.md")).toMatch(/defaults to\s+`pages`/);
  });
  it("pages, triage-fix and the triager all order milestone-first, and the state carries it", () => {
    for (const f of ["skills/migration-orchestrator/phases/pages.md", "skills/migration-orchestrator/phases/triage-fix.md", "agents/triager.md"]) {
      expect(read(f), f).toMatch(/milestone/i);
    }
    const skill = read("skills/migration-orchestrator/SKILL.md");
    expect(skill).toContain('"activeMilestone"');
    expect(skill).toContain('"milestones"');
    expect(read("skills/migration-orchestrator/phases/pages.md")).toContain("milestone-change");
  });
});
