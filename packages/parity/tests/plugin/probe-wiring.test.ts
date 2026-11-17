import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");
const md = (dir: string) =>
  readdirSync(resolve(root, dir))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `${dir}/${f}`);

// Three of four fixers in one migration were told, in their dispatch prompt, to measure with
// "a small playwright/bun script" and every parity command was "Optionally". The text that dispatches
// and the text that is dispatched must never suggest it again.
const SCRIPT = /(small|quick|little)\s+(playwright|bun|node|browser)[^\n]{0,15}script|playwright\/bun script/i;
const FORBIDDING = /never|do not|don't|instead of|only when/i;

describe("measuring instructions", () => {
  const files = [...md("agents"), ...md("skills/migration-orchestrator/phases")];

  it("scans a real set of files (floor)", () => {
    expect(files.length).toBeGreaterThan(15);
  });

  it("no phase or agent file suggests scripting a browser by hand", () => {
    const offences = files.flatMap((f) =>
      read(f)
        .split("\n")
        .filter((l) => SCRIPT.test(l) && !FORBIDDING.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(offences).toEqual([]);
  });

  it("the fixer, porter and qa name `parity probe` and the probeGap escape hatch", () => {
    for (const f of ["agents/fixer.md", "agents/porter.md", "agents/qa.md"]) {
      const t = read(f);
      expect(t, f).toContain("parity probe");
      expect(t, f).toContain("probeGap");
      expect(t, f).toContain("--golden");
    }
  });

  it("the orchestrator's dispatch checklist carries what every fixer prompt needs", () => {
    const t = read("skills/migration-orchestrator/phases/triage-fix.md");
    for (const needle of ["cand_url", "pages", "golden_dir", "parity probe", "parity gate", "baseline"]) {
      expect(t, needle).toContain(needle);
    }
    expect(read("skills/migration-orchestrator/phases/porting.md")).toContain("parity probe");
  });

  it("the triager locates source files instead of reading them", () => {
    expect(read("agents/triager.md")).toContain("Locate, do not read");
  });
});
