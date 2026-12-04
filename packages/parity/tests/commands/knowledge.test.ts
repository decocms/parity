import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aggregateGaps,
  knowledgeGapCommand,
  knowledgeGapsCommand,
} from "../../src/commands/knowledge.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("skill-gap log (#782)", () => {
  let a: ReturnType<typeof makeTmpDir>;
  let b: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    a = makeTmpDir("parity-gap-");
    b = makeTmpDir("parity-gap-");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    a.cleanup();
    b.cleanup();
    vi.restoreAllMocks();
  });

  it("ranks gaps across runs by frequency, folding case and spaces", () => {
    knowledgeGapCommand("Nuvemshop  checkout", { dir: a.path, agent: "porter" });
    knowledgeGapCommand("nuvemshop checkout", { dir: b.path, agent: "fixer" });
    knowledgeGapCommand("shopify metafields", { dir: b.path });
    const text = (d: string) => readFileSync(join(d, "skill-gaps.jsonl"), "utf8");
    const gaps = aggregateGaps([text(a.path), text(b.path), "{torn\n"]);
    expect(gaps.length).toBe(2);
    expect(gaps[0]).toMatchObject({ count: 2, agents: ["porter", "fixer"] });
    expect(gaps[1]).toMatchObject({ topic: "shopify metafields", count: 1 });
  });

  it("no log anywhere is 'nothing recorded' (exit 2), not an empty pass", () => {
    expect(knowledgeGapsCommand([a.path], {})).toBe(2);
    expect(knowledgeGapCommand("  ", { dir: a.path })).toBe(1);
  });
});
