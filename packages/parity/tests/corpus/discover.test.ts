import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { discoverCases } from "./discover.ts";

// Runnable without PARITY_CORPUS_DIR: proves the corpus suite's floor goes red, since the suite
// itself is skipped when there is no corpus.
const cleanups: Array<() => void> = [];
function tmp(): string {
  const t = makeTmpDir("corpus-floor-");
  cleanups.push(t.cleanup);
  return t.path;
}
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("corpus discovery floor", () => {
  it("a directory without cases/ is an error", () => {
    const r = discoverCases(tmp());
    expect(r.cases).toEqual([]);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it("an empty cases/ is an error", () => {
    const root = tmp();
    mkdirSync(join(root, "cases"));
    const r = discoverCases(root);
    expect(r.cases).toEqual([]);
    expect(r.errors.join()).toContain("no cases");
  });

  it("a case without expected.json is an error, a reviewed one is not", () => {
    const root = tmp();
    mkdirSync(join(root, "cases", "a"), { recursive: true });
    mkdirSync(join(root, "cases", "b"), { recursive: true });
    writeFileSync(join(root, "cases", "b", "expected.json"), "{}");
    const r = discoverCases(root);
    expect(r.cases.map((c) => [c.name, c.hasExpected])).toEqual([
      ["a", false],
      ["b", true],
    ]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("case a");
  });
});
