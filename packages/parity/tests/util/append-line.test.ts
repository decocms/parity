import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { readJsonl } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
afterEach(() => tmp.cleanup());

describe("events.jsonl after a writer killed mid-line", () => {
  it("loses only the cut line: the next event is not glued to it", () => {
    tmp = makeTmpDir("append-line-");
    emitEvent(tmp.path, "a");
    const file = join(tmp.path, "events.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf8")}{"ts":"2026-01-01","type":"b`);
    emitEvent(tmp.path, "c");
    emitEvent(tmp.path, "d");
    const types = readJsonl<{ type: string }>(file).map((e) => e.type);
    expect(types).toEqual(["a", "c", "d"]);
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
  });

  it("keeps a whole line that only lacks its newline, and a file that was all fragment starts clean", () => {
    tmp = makeTmpDir("append-line-");
    const file = join(tmp.path, "events.jsonl");
    writeFileSync(file, '{"type":"by-hand"}');
    emitEvent(tmp.path, "c");
    expect(readJsonl<{ type: string }>(file).map((e) => e.type)).toEqual(["by-hand", "c"]);
    writeFileSync(file, '{"type":"cu');
    emitEvent(tmp.path, "c");
    expect(readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
  });
});
