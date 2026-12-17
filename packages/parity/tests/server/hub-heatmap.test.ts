import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePage } from "../../src/hub/heatmap.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const PNG = Buffer.from("89504e470d0a1a0a", "hex"); // the signature is enough: the route serves bytes

describe("GET /api/heatmap", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let output: string;
  let h: Awaited<ReturnType<typeof startHub>>;

  /** A run whose report lists `results`; each `png` entry is also written under its screenshots/. */
  const run = (
    id: string,
    timestamp: string,
    results: Record<string, unknown>[],
    png: string[] = [],
  ) => {
    const runDir = join(output, "runs", id);
    mkdirSync(join(runDir, "screenshots"), { recursive: true });
    for (const n of png)
      writeFileSync(join(runDir, "screenshots", n), Buffer.concat([PNG, Buffer.from(id)]));
    writeFileSync(
      join(runDir, "report.json"),
      JSON.stringify({ id, timestamp, visualDiff: { results } }),
    );
    return runDir;
  };
  const row = (pagePath: string, viewport: string, name: string | undefined, pctDiff = 1.5) => ({
    pageKey: `${pagePath}::${viewport}`,
    pagePath,
    viewport,
    pctDiff,
    ...(name ? { heatmapPath: join(output, "x", "screenshots", name) } : {}),
  });
  const get = (qs: string) =>
    fetch(`${h.url}/api/heatmap${qs}`, { headers: { authorization: `Bearer ${TOKEN}` } });

  beforeEach(async () => {
    tmp = makeTmpDir("hub-heatmap-");
    dir = join(tmp.path, ".parity");
    output = join(tmp.path, "parity-output");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "fix", round: 1, queue: [] }),
    );
    h = await startHub({ port: 0, token: TOKEN, uiDir: "", dir });
  });
  afterEach(async () => {
    await h.close();
    tmp.cleanup();
  });

  it("serves the newest run's diff for the page and viewport", async () => {
    run(
      "run-old",
      "2026-01-01T00:00:00Z",
      [row("/", "mobile", "heatmap-aaa-home-diff.png")],
      ["heatmap-aaa-home-diff.png"],
    );
    run(
      "run-new",
      "2026-02-01T00:00:00Z",
      [row("/", "mobile", "heatmap-bbb-home-diff.png", 3.2)],
      ["heatmap-bbb-home-diff.png"],
    );
    const r = await get("?page=/&viewport=mobile");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-parity-run")).toBe("run-new");
    expect(r.headers.get("x-parity-pct-diff")).toBe("3.2");
    const body = Buffer.from(await r.arrayBuffer());
    expect(body.subarray(0, 8).equals(PNG)).toBe(true);
    expect(body.subarray(8).toString()).toBe("run-new"); // not the older run's file
  });

  it("falls back to an older run when the newest has no diff for that page", async () => {
    run(
      "run-old",
      "2026-01-01T00:00:00Z",
      [row("/p/x", "desktop", "heatmap-ccc-x-diff.png")],
      ["heatmap-ccc-x-diff.png"],
    );
    run("run-new", "2026-02-01T00:00:00Z", [
      row("/p/x", "desktop", undefined),
      row("/", "desktop", undefined),
    ]);
    const r = await get("?page=/p/x/?utm=1%23top&viewport=desktop"); // query, hash and trailing slash normalised away
    expect(r.status).toBe(200);
    expect(r.headers.get("x-parity-run")).toBe("run-old");
  });

  it("does not answer for another viewport or page", async () => {
    run(
      "r1",
      "2026-01-01T00:00:00Z",
      [row("/", "mobile", "heatmap-aaa-home-diff.png")],
      ["heatmap-aaa-home-diff.png"],
    );
    expect((await get("?page=/&viewport=desktop")).status).toBe(404);
    expect((await get("?page=/other&viewport=mobile")).status).toBe(404);
  });

  it("says 404 with a reason when nothing was ever compared", async () => {
    const r = await get("?page=/&viewport=mobile");
    expect(r.status).toBe(404);
    expect((await r.json()).error).toMatch(/no heatmap for \/ \(mobile\)/);
  });

  it("is 404, not a crash, when the report lists a diff whose file is gone", async () => {
    run("r1", "2026-01-01T00:00:00Z", [row("/", "mobile", "heatmap-aaa-home-diff.png")]);
    expect((await get("?page=/&viewport=mobile")).status).toBe(404);
  });

  it("rejects malformed parameters with 400", async () => {
    for (const qs of [
      "",
      "?page=/",
      "?viewport=mobile",
      "?page=/&viewport=watch",
      "?page=home&viewport=mobile",
      "?page=//evil.test/&viewport=mobile",
      "?page=https://evil.test/&viewport=mobile",
      "?page=/a%00b&viewport=mobile",
      "?page=/a%5Cb&viewport=mobile",
    ]) {
      expect((await get(qs)).status, qs).toBe(400);
    }
  });

  it("never serves a file outside the run's screenshots dir, whatever the report says", async () => {
    writeFileSync(join(tmp.path, "secret-diff.png"), "top secret");
    writeFileSync(join(tmp.path, "secret.txt"), "top secret");
    const runDir = run("r1", "2026-01-01T00:00:00Z", [
      { ...row("/a", "mobile", undefined), heatmapPath: join(tmp.path, "secret-diff.png") }, // absolute, outside
      { ...row("/b", "mobile", undefined), heatmapPath: "../../../secret.txt" }, // traversal, wrong shape
      { ...row("/c", "mobile", undefined), heatmapPath: "../../../../secret-diff.png" }, // traversal, right shape
      { ...row("/d", "mobile", undefined), heatmapPath: "/etc/passwd" },
      { ...row("/e", "mobile", undefined), heatmapPath: "heatmap-lnk-diff.png" }, // a symlink out of screenshots/
    ]);
    symlinkSync(join(tmp.path, "secret.txt"), join(runDir, "screenshots", "heatmap-lnk-diff.png"));
    for (const p of ["/a", "/b", "/c", "/d", "/e"]) {
      const r = await get(`?page=${p}&viewport=mobile`);
      expect(r.status, p).toBe(404);
      expect(await r.text(), p).not.toContain("top secret");
    }
    // The query is not a path either: traversal there is a 400, not a lookup.
    expect((await get("?page=/../../etc/passwd&viewport=../mobile")).status).toBe(400);
  });

  it("is behind the hub token like every other route", async () => {
    run(
      "r1",
      "2026-01-01T00:00:00Z",
      [row("/", "mobile", "heatmap-aaa-home-diff.png")],
      ["heatmap-aaa-home-diff.png"],
    );
    const r = await fetch(`${h.url}/api/heatmap?page=/&viewport=mobile`);
    expect(r.status).toBe(401);
  });
});

describe("normalizePage", () => {
  it("keeps the path and drops everything a page key does not carry", () => {
    expect(normalizePage("/")).toBe("/");
    expect(normalizePage("/?a=1")).toBe("/");
    expect(normalizePage("/a/b/")).toBe("/a/b");
    expect(normalizePage("/a?x=1#y")).toBe("/a");
  });
  it("refuses what is not a path", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "a",
      "//x",
      "http://x/",
      "/a\\b",
      `/${"a".repeat(600)}`,
    ]) {
      expect(normalizePage(bad as string | null)).toBeNull();
    }
  });
});
