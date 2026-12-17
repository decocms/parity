import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultOutput } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("defaultOutput", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp?.cleanup());

  it("is the target root's parity-output (where `parity run` writes), not one inside .parity", () => {
    tmp = makeTmpDir("default-output-");
    const dir = join(tmp.path, "target", ".parity");
    mkdirSync(join(tmp.path, "target", "parity-output", "runs"), { recursive: true });
    mkdirSync(dir, { recursive: true });
    expect(defaultOutput(dir)).toBe(join(tmp.path, "target", "parity-output"));
  });

  it("keeps a parity-output inside .parity when that is the only one", () => {
    tmp = makeTmpDir("default-output-");
    const dir = join(tmp.path, "target", ".parity");
    mkdirSync(join(dir, "parity-output"), { recursive: true });
    expect(defaultOutput(dir)).toBe(join(dir, "parity-output"));
  });
});
