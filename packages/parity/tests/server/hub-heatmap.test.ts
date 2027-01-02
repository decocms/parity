import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePage } from "../../src/hub/heatmap.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The route and its guards come from #857; the measurement it names (run, time, commit) is #1244.
const TOKEN = "hub-token";
const PNG = Buffer.from("89504e470d0a1a0a", "hex"); // the signature is enough: the route serves bytes

describe("GET /api/heatmap", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let output: string;
  let h: Awaited<ReturnType<typeof startHub>>;

  /** A run under `root` whose report lists `results`; each `png` entry is also written under its screenshots/. */
  const run = (
    id: string,
    timestamp: string,
    results: Record<string, unknown>[],
    png: string[] = [],
    root = output,
  ) => {
    const runDir = join(root, "runs", id);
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
    verdict: "diffs",
    ...(name ? { heatmapPath: join(output, "x", "screenshots", name) } : {}),
  });
  const get = (qs: string) =>
    fetch(`${h.url}/api/heatmap${qs}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const event = (o: object) =>
    appendFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-03-01T00:00:00Z", ...o })}\n`,
    );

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

  it("serves the newest run's diff for the page and viewport, and says which measurement it is", async () => {
    run(
      "run-old",
      "2026-01-01T00:00:00Z",
      [row("/", "mobile", "heatmap-aaa-mobile-diff.png")],
      ["heatmap-aaa-mobile-diff.png"],
    );
    run(
      "run-new",
      "2026-02-01T00:00:00Z",
      [row("/", "mobile", "heatmap-bbb-mobile-diff.png", 3.2)],
      ["heatmap-bbb-mobile-diff.png"],
    );
    const r = await get("?page=/&viewport=mobile");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-parity-run")).toBe("run-new");
    expect(decodeURIComponent(r.headers.get("x-parity-run-at") ?? "")).toBe("2026-02-01T00:00:00Z");
    expect(r.headers.get("x-parity-pct-diff")).toBe("3.2");
    expect(r.headers.get("x-parity-verdict")).toBe("diffs");
    // A `parity run` started outside the hub records no commit: none is said, none is borrowed.
    expect(r.headers.get("x-parity-commit")).toBeNull();
    const body = Buffer.from(await r.arrayBuffer());
    expect(body.subarray(0, 8).equals(PNG)).toBe(true);
    expect(body.subarray(8).toString()).toBe("run-new"); // not the older run's file
  });

  it("a reading the hub took counts beside the migration's runs, with the commit it measured", async () => {
    run(
      "run-main",
      "2026-01-01T00:00:00Z",
      [row("/", "desktop", "heatmap-aaa-desktop-diff.png")],
      ["heatmap-aaa-desktop-diff.png"],
    );
    run(
      "read-1",
      "2026-02-01T00:00:00Z",
      [row("/", "desktop", "heatmap-bbb-desktop-diff.png")],
      ["heatmap-bbb-desktop-diff.png"],
      join(dir, "readings"),
    );
    event({ type: "measure-now-start", id: "m-1", kind: "parity", commit: "0123456789abcdef" });
    event({ type: "measure-now-end", id: "m-1", runId: "read-1", outcome: "measured" });
    // The candidate now serves another commit: the screen is told both, and says the heatmap is older.
    writeFileSync(
      join(dir, "previews.json"),
      JSON.stringify({
        previews: [
          {
            key: "branch:main",
            kind: "branch",
            sha: "fedcba9876",
            port: 1,
            url: "http://127.0.0.1:4100",
            cwd: "/",
            log: "",
            at: "2026-03-01T00:00:00Z",
          },
        ],
      }),
    );
    const r = await get(
      `?page=/&viewport=desktop&cand=${encodeURIComponent("http://127.0.0.1:4100/")}`,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("x-parity-run")).toBe("read-1");
    expect(r.headers.get("x-parity-commit")).toBe("0123456789abcdef");
    expect(r.headers.get("x-parity-commit-now")).toBe("fedcba9876");
    // Another address is another preview: no commit is claimed for it.
    const other = await get(
      `?page=/&viewport=desktop&cand=${encodeURIComponent("http://127.0.0.1:4999/")}`,
    );
    expect(other.headers.get("x-parity-commit-now")).toBeNull();
  });

  it("falls back to an older run when the newest has no diff for that page", async () => {
    run(
      "run-old",
      "2026-01-01T00:00:00Z",
      [row("/p/x", "desktop", "heatmap-ccc-desktop-diff.png")],
      ["heatmap-ccc-desktop-diff.png"],
    );
    run("run-new", "2026-02-01T00:00:00Z", [
      row("/p/x", "desktop", undefined),
      row("/", "desktop", undefined),
    ]);
    const r = await get("?page=/p/x/?utm=1%23top&viewport=desktop"); // query, hash and trailing slash normalised away
    expect(r.status).toBe(200);
    expect(r.headers.get("x-parity-run")).toBe("run-old");
  });

  it("does not borrow another device's or another page's heatmap", async () => {
    run(
      "r1",
      "2026-01-01T00:00:00Z",
      [
        row("/", "mobile", "heatmap-aaa-mobile-diff.png"),
        row("/p/x", "desktop", "heatmap-bbb-desktop-diff.png"),
      ],
      ["heatmap-aaa-mobile-diff.png", "heatmap-bbb-desktop-diff.png"],
    );
    expect((await get("?page=/&viewport=mobile")).status).toBe(200); // the fixture does serve something
    for (const qs of [
      "?page=/&viewport=desktop",
      "?page=/&viewport=tablet",
      "?page=/other&viewport=mobile",
      "?page=/p&viewport=desktop",
    ])
      expect((await get(qs)).status, qs).toBe(404);
  });

  it("says nothing was measured, with a 404, when nothing was ever compared", async () => {
    const r = await get("?page=/&viewport=mobile");
    expect(r.status).toBe(404);
    expect((await r.json()).error).toMatch(/nothing was measured for \/ \(mobile\)/);
  });

  it("is 404, not a crash, when the report lists a diff whose file is gone, or the report is torn", async () => {
    run("r1", "2026-01-01T00:00:00Z", [row("/", "mobile", "heatmap-aaa-mobile-diff.png")]);
    const torn = run("r2", "2026-02-01T00:00:00Z", []);
    writeFileSync(join(torn, "report.json"), "{ not json");
    expect((await get("?page=/&viewport=mobile")).status).toBe(404);
  });

  it("rejects malformed parameters with 400", async () => {
    const bad = [
      "",
      "?page=/",
      "?viewport=mobile",
      "?page=/&viewport=watch",
      "?page=home&viewport=mobile",
      "?page=//evil.test/&viewport=mobile",
      "?page=https://evil.test/&viewport=mobile",
      "?page=/a%00b&viewport=mobile",
      "?page=/a%5Cb&viewport=mobile",
    ];
    expect(bad).toHaveLength(9);
    for (const qs of bad) expect((await get(qs)).status, qs).toBe(400);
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
    const pages = ["/a", "/b", "/c", "/d", "/e"];
    expect(pages).toHaveLength(5);
    for (const p of pages) {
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
      [row("/", "mobile", "heatmap-aaa-mobile-diff.png")],
      ["heatmap-aaa-mobile-diff.png"],
    );
    expect((await fetch(`${h.url}/api/heatmap?page=/&viewport=mobile`)).status).toBe(401);
    expect(
      (
        await fetch(`${h.url}/api/heatmap?page=/&viewport=mobile`, {
          headers: { authorization: "Bearer nope" },
        })
      ).status,
    ).toBe(401);
    expect((await get("?page=/&viewport=mobile")).status).toBe(200);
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
    const bad = [null, undefined, "", "a", "//x", "http://x/", "/a\\b", `/${"a".repeat(600)}`];
    expect(bad).toHaveLength(8);
    for (const b of bad) expect(normalizePage(b as string | null)).toBeNull();
  });
});
