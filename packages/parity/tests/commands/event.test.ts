import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eventCommand } from "../../src/commands/event.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir();
afterEach(() => tmp.cleanup());

describe("parity event round-summary", () => {
  it("appends the data unchanged", () => {
    const dir = tmp.path;
    const data = {
      round: 3,
      score: 94,
      prs: [{ n: 41, title: "fix header" }],
      hunt: { tested: 17, found: 4, filed: 4 },
      next: ["a", "b", "c"],
      text: "Done.",
    };
    expect(eventCommand("round-summary", { dir, data: JSON.stringify(data) })).toBe(0);
    const line = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim());
    const { ts, type, ...rest } = line;
    expect(ts).toBeTruthy();
    expect(type).toBe("round-summary");
    expect(rest).toEqual(data);
  });
});
