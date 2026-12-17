import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileSignature, memoizeBySignature } from "../../src/server/hub-util.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir();
afterEach(() => tmp.cleanup());

describe("memoizeBySignature", () => {
  it("computes once while the signature holds and the ttl has not passed", () => {
    let sig = "a";
    let clock = 0;
    let calls = 0;
    const get = memoizeBySignature(() => sig, () => ++calls, 1000, () => clock);
    expect([get(), get(), get()]).toEqual([1, 1, 1]);
    expect(calls).toBe(1); // floor: the compute ran at all, so "1 call" is not an untouched counter
    clock = 999;
    expect(get()).toBe(1);
    clock = 1000; // ttl: a new run report touches no signed file
    expect(get()).toBe(2);
    sig = "b"; // a signed file moved: recompute inside the ttl
    expect(get()).toBe(3);
  });
});

describe("fileSignature", () => {
  it("moves when a file changes, and tells absent from empty", () => {
    const dir = tmp.path;
    mkdirSync(dir, { recursive: true });
    const absent = fileSignature(dir, ["events.jsonl", "migration.json"]);
    expect(absent).toBe("-|-");
    writeFileSync(join(dir, "events.jsonl"), "");
    const empty = fileSignature(dir, ["events.jsonl", "migration.json"]);
    expect(empty).not.toBe(absent);
    writeFileSync(join(dir, "events.jsonl"), "{}\n");
    utimesSync(join(dir, "events.jsonl"), new Date(1e12), new Date(1e12));
    expect(fileSignature(dir, ["events.jsonl", "migration.json"])).not.toBe(empty);
  });
});
