import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireLock, knownProducts, recorder } from "../src/manifest.ts";
import { rollbackTargets } from "../src/rollback.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "catalog-manifest-"));

describe("knownProducts (store-wide index)", () => {
  it("latest live id + hash per key, deleted ids excluded, other stores ignored", () => {
    const cwd = tmp();
    const a = recorder(join(cwd, "run-a"), "a", "S1", cwd);
    const b = recorder(join(cwd, "run-b"), "b", "S1", cwd);
    const other = recorder(join(cwd, "run-c"), "c", "S2", cwd);
    a({ type: "product", key: "tee", action: "created", id: 1, hash: "h1" });
    a({ type: "product", key: "polo", action: "created", id: 2, hash: "h2" });
    b({ type: "product", key: "tee", action: "updated", id: 1, hash: "h3" });
    b({ type: "product", key: "polo", action: "deleted", id: 2 });
    b({ type: "product", key: "cap", action: "failed", error: "x" });
    other({ type: "product", key: "hat", action: "created", id: 9, hash: "h9" });
    const k = knownProducts("S1", cwd);
    expect([...k.hashes]).toEqual([["tee", { id: 1, hash: "h3" }]]);
    expect([...k.live]).toEqual([["tee", 1]]);
  });

  it("an empty catalog root knows nothing (and does not throw)", () => {
    const k = knownProducts("S1", tmp());
    expect(k.hashes.size + k.live.size).toBe(0);
  });
});

describe("acquireLock", () => {
  it("one writer per store: a second acquire fails while the holder is alive", () => {
    const cwd = tmp();
    const release = acquireLock("S1", "r1", cwd);
    expect(() => acquireLock("S1", "r2", cwd)).toThrow(/locked by run r1/);
    expect(() => acquireLock("S2", "r2", cwd)()).not.toThrow(); // other store: independent
    release();
    expect(() => acquireLock("S1", "r2", cwd)()).not.toThrow();
  });

  it("takes over a lock whose process is gone", () => {
    const cwd = tmp();
    const file = join(cwd, ".parity", "catalog", "store-S1.lock");
    acquireLock("S1", "r0", cwd); // creates the dir; overwritten below
    writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, run: "dead" }));
    const release = acquireLock("S1", "r1", cwd);
    release();
    expect(existsSync(file)).toBe(false);
  });
});

describe("rollbackTargets", () => {
  it("only this store's created rows, newest first, deleted and duplicate ids skipped", () => {
    const cwd = tmp();
    const dir = join(cwd, "run");
    const s1 = recorder(dir, "r", "S1", cwd);
    const s2 = recorder(dir, "r", "S2", cwd);
    s1({ type: "category", key: "men", action: "created", id: 10 });
    s1({ type: "product", key: "a", action: "created", id: 1 });
    s1({ type: "product", key: "b", action: "created", id: 2 });
    s1({ type: "product", key: "b", action: "created", id: 2 }); // adopted on resume
    s1({ type: "product", key: "c", action: "updated", id: 3 });
    s1({ type: "product", key: "a", action: "deleted", id: 1 });
    s2({ type: "product", key: "z", action: "created", id: 99 });
    expect(rollbackTargets(dir, "S1").map((r) => `${r.type}:${r.id}`)).toEqual([
      "product:2",
      "category:10",
    ]);
  });
});
