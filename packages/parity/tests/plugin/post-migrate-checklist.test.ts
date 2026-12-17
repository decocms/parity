import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const phase = (f: string) => readFileSync(resolve(root, "skills/migration-orchestrator/phases", f), "utf8");

// The scaffold gaps of `deco-migrate` are only caught if the orchestrator is told to look.
// The guard is on the phase text: a silent removal would put the gaps back with no failing check.
describe("post-deco-migrate checklist", () => {
  const porting = phase("porting.md");
  const start = porting.indexOf("**Post-`deco-migrate` checklist.**");
  const section = start < 0 ? "" : porting.slice(start, porting.indexOf("After: advance to `build-green`.", start));

  it("exists", () => {
    expect(start).toBeGreaterThan(-1);
    expect(section.length).toBeGreaterThan(0);
  });

  it.each(["headers-immutable", "theme-block-renamed", "font-flattened", "theme-block-conflict", "ci-opt-in"])(
    "records the %s decision",
    (id) => expect(section).toContain(id),
  );

  it("never overwrites an existing Theme.json and stays idempotent", () => {
    expect(section).toContain("only if `.deco/blocks/Theme.json` does not\n   exist");
    expect(section).toContain("never overwrite it");
    expect(section).toContain("idempotent");
  });

  it("is referenced from workflows and go-live", () => {
    for (const f of ["workflows.md", "parity.md"]) expect(phase(f)).toContain("Post-`deco-migrate` checklist");
  });
});
