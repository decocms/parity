import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CACHE_DIR,
  ageText,
  mayReadCandidate,
  migrationDir,
  openMeasureCache,
  previewAt,
  recordingId,
  samePreview,
} from "../../src/engine/measure-cache.ts";
import type { PreviewRecord } from "../../src/hub/preview-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let parity: string;
beforeEach(() => {
  tmp = makeTmpDir("measure-cache-");
  parity = join(tmp.path, "target", ".parity");
  mkdirSync(parity, { recursive: true });
  writeFileSync(
    join(parity, "migration.json"),
    JSON.stringify({ source: { prodUrl: "https://acme.example.com/" } }),
  );
});
afterEach(() => tmp.cleanup());

const key = (over: Record<string, unknown> = {}) => ({
  kind: "heatmap-prod",
  recording: "rec-1",
  page: "/",
  viewport: "mobile",
  selector: ".shelf",
  ...over,
});

const entries = () => readdirSync(join(parity, CACHE_DIR)).filter((n) => !n.startsWith("."));

describe("measure cache: a key names everything that can change the answer", () => {
  it("answers what it stored, with when, and copies its files out", () => {
    const c = openMeasureCache(parity, { now: () => Date.parse("2027-01-01T10:00:00Z") });
    const png = join(tmp.path, "crop.png");
    writeFileSync(png, "pixels");
    expect(c.put(key(), { height: 300 }, { "prod.png": png })).toBe(true);
    const out = join(tmp.path, "out", "prod.png");
    const hit = c.get<{ height: number }>(key(), { files: { "prod.png": out } });
    expect(hit?.value).toEqual({ height: 300 });
    expect(hit?.reused.at).toBe("2027-01-01T10:00:00.000Z");
    expect(readFileSync(out, "utf8")).toBe("pixels");
  });

  // One invalidation per thing that can change the answer: each changed key is a miss.
  const changes: Array<[string, Record<string, unknown>]> = [
    ["a new recording", { recording: "rec-2" }],
    ["another selector", { selector: ".hero" }],
    ["another viewport", { viewport: "desktop" }],
    ["another page", { page: "/c/shoes" }],
    ["another commit", { commit: "b2" }],
  ];
  it.each(changes)("%s never reads the old entry", (_n, over) => {
    const c = openMeasureCache(parity);
    c.put(key({ commit: "a1" }), { height: 300 });
    expect(c.get(key({ commit: "a1" }))).not.toBeNull();
    expect(c.get(key({ commit: "a1", ...over }))).toBeNull();
  });
  it("the table above is not empty", () => expect(changes.length).toBe(5));

  it("another build of parity never reads the old entry", async () => {
    openMeasureCache(parity).put(key(), { height: 300 });
    const { vi } = await import("vitest");
    vi.resetModules();
    vi.doMock("../../src/util/version.ts", () => ({ getPackageVersion: () => "999.0.0" }));
    const other = await import("../../src/engine/measure-cache.ts");
    expect(other.openMeasureCache(parity).get(key())).toBeNull();
    vi.doUnmock("../../src/util/version.ts");
    vi.resetModules();
  });

  it("key order does not matter", () => {
    const c = openMeasureCache(parity);
    c.put({ a: 1, b: { y: 2, x: 1 } }, "v");
    expect(c.get({ b: { x: 1, y: 2 }, a: 1 })?.value).toBe("v");
  });

  it("an entry older than the caller's limit is a miss", () => {
    let t = Date.parse("2027-01-01T10:00:00Z");
    const c = openMeasureCache(parity, { now: () => t });
    c.put(key(), 1);
    t += 16 * 60_000;
    expect(c.get(key(), { maxAgeMs: 15 * 60_000 })).toBeNull();
    expect(c.get(key())).not.toBeNull();
  });

  it("an entry whose file went missing is a miss, not half an answer", () => {
    const c = openMeasureCache(parity);
    const png = join(tmp.path, "a.png");
    writeFileSync(png, "x");
    c.put(key(), 1, { "prod.png": png });
    const [dir] = entries();
    writeFileSync(
      join(parity, CACHE_DIR, dir as string, "entry.json"),
      JSON.stringify({ key: {}, at: "", value: 1, files: [] }),
    );
    expect(c.get(key(), { files: { "prod.png": join(tmp.path, "o.png") } })).toBeNull();
  });
});

describe("measure cache: written whole, by two agents at once, bounded", () => {
  it("a newer measurement of one key replaces the older (an expired read, a --fresh), and leaves no leftovers", () => {
    const a = openMeasureCache(parity);
    const b = openMeasureCache(parity);
    expect(a.put(key(), { by: "a" })).toBe(true);
    expect(b.put(key(), { by: "b" })).toBe(true);
    expect(entries()).toHaveLength(1);
    expect(readdirSync(join(parity, CACHE_DIR)).filter((n) => n.startsWith("."))).toEqual([]);
    expect(a.get<{ by: string }>(key())?.value.by).toBe("b");
  });

  it("two agents writing one key at once, each in its own process, leave one whole entry", async () => {
    // Each process writes the same key 30 times with a file, as fast as it can; the other reads meanwhile.
    const script = join(tmp.path, "writer.ts");
    const png = join(tmp.path, "crop.png");
    writeFileSync(png, "x".repeat(200_000));
    writeFileSync(
      script,
      `import { openMeasureCache } from ${JSON.stringify(resolve(__dirname, "../../src/engine/measure-cache.ts"))};
const [dir, who, png] = process.argv.slice(2);
const c = openMeasureCache(dir);
let torn = 0;
for (let i = 0; i < 30; i++) {
  c.put({ kind: "race" }, { who, i }, { "crop.png": png });
  const hit = c.get({ kind: "race" }, { files: { "crop.png": dir + "/../out-" + who + ".png" } });
  if (hit && (typeof hit.value.i !== "number" || require("node:fs").statSync(dir + "/../out-" + who + ".png").size !== 200000)) torn++;
}
console.log(JSON.stringify({ torn }));
`,
    );
    const run = (who: string) =>
      new Promise<string>((done, fail) => {
        const p = spawn("bun", [script, parity, who, png], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        p.stdout.on("data", (d) => {
          out += d;
        });
        p.on("error", fail);
        p.on("exit", (code) =>
          code === 0 ? done(out) : fail(new Error(`writer ${who} exited ${code}`)),
        );
      });
    const outs = await Promise.all([run("a"), run("b")]);
    expect(outs).toHaveLength(2);
    for (const o of outs) expect(JSON.parse(o).torn).toBe(0);
    expect(entries()).toHaveLength(1);
    expect(readdirSync(join(parity, CACHE_DIR)).filter((n) => n.startsWith("."))).toEqual([]);
    const hit = openMeasureCache(parity).get<{ who: string; i: number }>({ kind: "race" });
    expect(["a", "b"]).toContain(hit?.value.who);
  }, 30_000);

  it("past its size the oldest entries go first", () => {
    const c = openMeasureCache(parity, { maxBytes: 4_000 });
    const big = "x".repeat(1_000);
    for (let i = 0; i < 8; i++) c.put(key({ page: `/${i}` }), big);
    const left = entries();
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(8);
    // The newest survives, the oldest went.
    expect(c.get(key({ page: "/7" }))).not.toBeNull();
    expect(c.get(key({ page: "/0" }))).toBeNull();
  });

  it("a cache it cannot write is a miss next time, never an error", () => {
    const blocked = join(tmp.path, "file-not-dir");
    writeFileSync(blocked, "");
    const c = openMeasureCache(blocked);
    expect(c.put(key(), 1)).toBe(false);
    expect(c.get(key())).toBeNull();
  });
});

describe("measure cache: whose side, which commit, which migration", () => {
  it("only an author's own run reads the candidate back; a judge, the hub's gate and an opt-out never do", () => {
    expect(mayReadCandidate({ PARITY_AGENT: "porter" })).toBe(true);
    expect(mayReadCandidate({ PARITY_AGENT: "fixer" })).toBe(true);
    for (const judge of ["qa", "reviewer", "security", "card-reviewer", ""])
      expect(mayReadCandidate({ PARITY_AGENT: judge })).toBe(false);
    expect(mayReadCandidate({})).toBe(false);
    expect(mayReadCandidate({ PARITY_AGENT: "porter", PARITY_MEASURE_CACHE: "off" })).toBe(false);
  });

  it("the candidate's commit comes from the hub's preview serving that origin, only while its server is ours", () => {
    const previews = [
      {
        key: "task:a",
        kind: "task",
        sha: "abc1234",
        port: 4100,
        url: "http://127.0.0.1:4100",
        pid: 42,
        cwd: "/w/a",
        log: "",
        at: "",
      },
      {
        key: "task:b",
        kind: "task",
        port: 4101,
        url: "http://127.0.0.1:4101",
        cwd: "/w/b",
        log: "",
        at: "",
      },
    ] as PreviewRecord[];
    const ours = () => true;
    expect(previewAt(previews, "http://127.0.0.1:4100/c/shoes?x=1", ours)).toEqual({
      sha: "abc1234",
      pid: 42,
    });
    // Reserved, nothing built: no commit to key by.
    expect(previewAt(previews, "http://127.0.0.1:4101/", ours)).toBeNull();
    // Another URL (an agent's own dev server) is never keyed by a commit.
    expect(previewAt(previews, "http://localhost:3000/", ours)).toBeNull();
    // The server went away (or the port is someone else's now).
    expect(previewAt(previews, "http://127.0.0.1:4100/", () => false)).toBeNull();
    expect(samePreview({ sha: "a", pid: 1 }, { sha: "a", pid: 1 })).toBe(true);
    expect(samePreview({ sha: "a", pid: 1 }, { sha: "b", pid: 1 })).toBe(false);
    expect(samePreview({ sha: "a", pid: 1 }, { sha: "a", pid: 2 })).toBe(false);
    expect(samePreview(null, null)).toBe(false);
  });

  it("finds the migration from a recording, from a worktree under it, and not from elsewhere", () => {
    const golden = join(parity, "golden");
    const wt = join(parity, "worktrees", "port-x", "src");
    mkdirSync(golden, { recursive: true });
    mkdirSync(wt, { recursive: true });
    expect(migrationDir([golden])).toBe(parity);
    expect(migrationDir([wt])).toBe(parity);
    expect(migrationDir([join(tmp.path, "target")])).toBe(parity);
    expect(migrationDir([undefined, join(tmp.path)])).toBeNull();
  });

  it("a recording's identity is its context's bytes", () => {
    const rec = join(tmp.path, "rec");
    mkdirSync(rec);
    expect(recordingId(rec)).toBeNull();
    writeFileSync(join(rec, "context.json"), '{"recordedAt":"1"}');
    const one = recordingId(rec);
    writeFileSync(join(rec, "context.json"), '{"recordedAt":"2"}');
    expect(recordingId(rec)).not.toBe(one);
    expect(existsSync(join(rec, "context.json"))).toBe(true);
  });

  it("ages read as a person says them", () => {
    const t = Date.parse("2027-01-01T10:00:00Z");
    expect(ageText("2027-01-01T09:59:30Z", t)).toBe("30 s ago");
    expect(ageText("2027-01-01T09:57:00Z", t)).toBe("3 min ago");
    expect(ageText("2027-01-01T07:00:00Z", t)).toBe("3 h ago");
  });
});
