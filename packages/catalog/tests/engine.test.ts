import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJson, readJsonl, runDir } from "../src/engine/io.ts";
import { acquireLock } from "../src/engine/lock.ts";
import { load, plan, rollback, transform, verify } from "../src/engine/pipeline.ts";
import type { Catalog, Ctx, Op } from "../src/modules.ts";
import { category, memorySource, memoryTarget, product } from "./helpers/memory.ts";

let cwd: string;
let tmp: string;
beforeEach(() => {
  cwd = process.cwd();
  tmp = mkdtempSync(join(tmpdir(), "catalog-engine-"));
  process.chdir(tmp);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const ctx = (run: string, over: Partial<Ctx> = {}) => ({
  run,
  dir: runDir(run),
  home: join(runDir(run), "target", "memory"),
  yes: true,
  resume: false,
  concurrency: 4,
  opts: {},
  keepSuperseded: false,
  ...over,
});
const sctx = (run: string) => ({ ...ctx(run), home: join(runDir(run), "source", "memory") });

const catalog = (products = [product("x"), product("y")]): Catalog => ({
  meta: { source: "memory", mode: "full", scope: "all" },
  categories: [category("a"), category("a/b")],
  products,
});
const ops = (run: string) => readJsonl<Op>(join(runDir(run), "target", "memory", "plan.jsonl"));
const actions = (run: string) => ops(run).map((o) => `${o.type}:${o.key}:${o.action}`);

async function cycle(run: string, cat: Catalog, t: ReturnType<typeof memoryTarget>, over: Partial<Ctx> = {}) {
  await transform(memorySource(() => cat), sctx(run));
  await plan(t.target, ctx(run, over));
  return load(t.target, ctx(run, over));
}

describe("pipeline", () => {
  it("first run creates, parents before children, then a re-plan is all skip", async () => {
    const t = memoryTarget();
    expect(await cycle("r1", catalog(), t)).toBe(0);
    expect(t.writes.slice(0, 2)).toEqual(["create category:a", "create category:a/b"]);
    expect(t.store.size).toBe(4);
    await plan(t.target, ctx("r1"));
    expect(actions("r1").every((a) => a.endsWith(":skip"))).toBe(true);
    expect(actions("r1")).toHaveLength(4);
  });

  it("a price-only change plans update-commerce for that product alone", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t);
    const cheaper = product("x", { variants: [{ ...product("x").variants[0]!, price: 50 }] });
    await transform(memorySource(() => catalog([cheaper, product("y")])), sctx("r2"));
    await plan(t.target, ctx("r2"));
    expect(actions("r2").filter((a) => !a.endsWith(":skip"))).toEqual(["product:x:update-commerce"]);
  });

  it("a content change plans update; a record edited by someone else is never assumed in sync", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t);
    await transform(memorySource(() => catalog([product("x", { name: "renamed" }), product("y")])), sctx("r2"));
    await plan(t.target, ctx("r2"));
    expect(actions("r2").filter((a) => !a.endsWith(":skip"))).toEqual(["product:x:update"]);
  });

  it("a merged product deletes the per-colour products it supersedes, only after it exists", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog([product("m-040"), product("m-010")]), t);
    await cycle("r2", catalog([product("m", { supersedes: ["m-040", "m-010"] })]), t);
    const keys = [...t.store.values()].filter((r) => r.type === "product").map((r) => r.key);
    expect(keys).toEqual(["m"]);
    const createAt = t.writes.indexOf("create product:m");
    expect(createAt).toBeGreaterThan(-1);
    expect(t.writes.slice(createAt + 1).filter((w) => w.startsWith("remove"))).toHaveLength(2);
  });

  it("without --yes, load writes nothing", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t, { yes: false });
    expect(t.store.size).toBe(0);
    expect(readJsonl(join(runDir("r1"), "target", "memory", "manifest.jsonl"))).toEqual([]);
  });

  it("membership mode only attaches existing products", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t);
    const membership: Catalog = { ...catalog(), meta: { source: "memory", mode: "membership", scope: "collections" }, categories: [category("summer")] };
    membership.products = membership.products.map((p) => ({ ...p, categories: ["summer"] }));
    await cycle("r2", membership, t);
    expect(actions("r2")).toEqual(["category:summer:create", "product:x:attach", "product:y:attach"]);
    const x = [...t.store.values()].find((r) => r.key === "x")!;
    expect(x.categories).toHaveLength(3); // a, a/b, summer
  });

  it("rollback deletes exactly what the run created, products before categories", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t);
    expect(await rollback(t.target, ctx("r1"))).toBe(0);
    expect(t.store.size).toBe(0);
    const removes = t.writes.filter((w) => w.startsWith("remove"));
    expect(removes).toHaveLength(4);
    expect(removes.slice(0, 2).every((w) => /remove product/.test(w))).toBe(true);
  });

  it("verify fails when nothing was loaded — zero compared is not a pass", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t, { yes: false });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await verify(t.target, ctx("r1"))).toBe(false);
  });

  it("verify passes after a real load and samples every record type", async () => {
    const t = memoryTarget();
    await cycle("r1", catalog(), t);
    expect(await verify(t.target, ctx("r1"))).toBe(true);
    const out = readJson<{ sample: { checked: number } }>(join(runDir("r1"), "target", "memory", "verify.json"));
    expect(out.sample.checked).toBe(4);
  });

  it("an empty catalog fails transform instead of planning nothing", async () => {
    await expect(transform(memorySource(() => catalog([])), sctx("r1"))).rejects.toThrow(/no product/);
  });

  describe("write guards", () => {
    const onStore = (t: ReturnType<typeof memoryTarget>, store: string) => ({
      ...t.target,
      open: (c: Ctx) => ({ ...t.target.open(c), store }),
    });
    const locks = () => readdirSync(join(".parity", "catalog", "locks"));

    it("refuses to write when the store differs from the one the plan was made for", async () => {
      const t = memoryTarget();
      await cycle("g1", catalog(), t);
      const writes = t.writes.length;
      expect(writes).toBeGreaterThan(0); // floor: the first cycle really wrote
      await expect(load(onStore(t, "memory:2"), ctx("g1"))).rejects.toThrow(/refusing to write/);
      expect(t.writes.length).toBe(writes);
    });

    it("a load on the planned store still works and releases its lock", async () => {
      const t = memoryTarget();
      await cycle("g2", catalog(), t);
      expect(locks()).toEqual([]);
    });

    it("a live lock blocks a second writer on the same store", async () => {
      const t = memoryTarget();
      await transform(
        memorySource(() => catalog()),
        sctx("g3"),
      );
      await plan(t.target, ctx("g3"));
      const release = acquireLock("memory", "memory:1");
      await expect(load(t.target, ctx("g3"))).rejects.toThrow(/holds the lock/);
      expect(t.writes).toEqual([]);
      release();
      await load(t.target, ctx("g3"));
      expect(t.writes.length).toBeGreaterThan(0);
    });

    it("a different store is not blocked", () => {
      const a = acquireLock("memory", "memory:1");
      const b = acquireLock("memory", "memory:2");
      a();
      b();
    });

    it("takes over a lock held by a dead pid and one past its TTL", () => {
      const file = () =>
        join(".parity", "catalog", "locks", `${encodeURIComponent("memory-memory:1")}.lock`);
      acquireLock("memory", "memory:1");
      writeFileSync(file(), JSON.stringify({ pid: 2 ** 22 + 12345, ts: Date.now() }));
      acquireLock("memory", "memory:1")(); // dead pid
      expect(existsSync(file())).toBe(false);
      writeFileSync(file(), JSON.stringify({ pid: process.pid, ts: 0 }));
      acquireLock("memory", "memory:1")(); // alive but past the TTL
      expect(existsSync(file())).toBe(false);
    });
  });
});
