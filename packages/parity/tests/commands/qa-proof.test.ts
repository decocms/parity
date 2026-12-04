import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proofGate } from "../../src/commands/qa.ts";
import type { Issue } from "../../src/types/schema.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const base: Issue = {
  id: "x",
  severity: "high",
  category: "visual",
  check: "Header",
  page: "/",
  summary: "Header: logo 24px mais baixo",
};

describe("qa file proof gate", () => {
  let tmp = makeTmpDir();
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => tmp.cleanup());

  it("passes a finding whose artifact is on disk, or that carries a verify command", () => {
    const shot = join(tmp.path, "diff.png");
    writeFileSync(shot, "png");
    const withArtifact = {
      ...base,
      id: "a",
      evidence: [{ kind: "screenshot" as const, path: shot }],
    };
    const withVerify = {
      ...base,
      id: "v",
      verify: "parity heatmap --prod … --cand … --selector header",
    };
    const { proven, unproven } = proofGate([withArtifact, withVerify]);
    expect(proven.map((i) => i.id)).toEqual(["a", "v"]);
    expect(unproven).toEqual([]);
  });

  it("holds a bare assertion and a finding citing a missing artifact, each with its reason", () => {
    const bare = { ...base, id: "bare" };
    const ghost = {
      ...base,
      id: "ghost",
      verify: "parity heatmap …",
      evidence: [{ kind: "screenshot" as const, path: join(tmp.path, "never-saved.png") }],
    };
    const { proven, unproven } = proofGate([bare, ghost]);
    expect(proven).toEqual([]);
    // Floor: both were judged, not skipped.
    expect(unproven).toHaveLength(2);
    expect(unproven[0]).toMatchObject({
      id: "bare",
      reason: expect.stringContaining("no artifact"),
    });
    expect(unproven[1]).toMatchObject({
      id: "ghost",
      reason: expect.stringContaining("never-saved.png"),
    });
  });
});
