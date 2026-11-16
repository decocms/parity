import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DriftReport,
  driftCommand,
  groupFiles,
  groupOf,
  parseCommitLog,
  parseNameStatus,
  resolveDriftInputs,
  runDrift,
} from "../../src/commands/drift.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("parseCommitLog", () => {
  it("parses records and keeps subjects with odd characters", () => {
    const out =
      'aaa\x1fAda\x1f2026-01-01T00:00:00+00:00\x1ffix: a | b "c"\x1e\nbbb\x1fBob\x1f2026-01-02T00:00:00+00:00\x1fsecond\x1e\n';
    expect(parseCommitLog(out)).toEqual([
      { sha: "aaa", author: "Ada", date: "2026-01-01T00:00:00+00:00", subject: 'fix: a | b "c"' },
      { sha: "bbb", author: "Bob", date: "2026-01-02T00:00:00+00:00", subject: "second" },
    ]);
  });
  it("empty log is an empty list", () => {
    expect(parseCommitLog("")).toEqual([]);
    expect(parseCommitLog("\n")).toEqual([]);
  });
});

describe("parseNameStatus / groupFiles", () => {
  const out = [
    "M\tsections/Hero.tsx",
    "A\tsrc/components/My Card.tsx",
    "R100\tislands/Old.tsx\tislands/New.tsx",
    "D\tREADME.md",
    "A\tsrc/components/B.tsx",
    "",
  ].join("\n");
  it("handles renames and paths with spaces", () => {
    const files = parseNameStatus(out);
    expect(files).toHaveLength(5);
    expect(files[1]).toMatchObject({ path: "src/components/My Card.tsx", status: "A" });
    expect(files[2]).toEqual({
      path: "islands/New.tsx",
      oldPath: "islands/Old.tsx",
      status: "R",
      group: "islands",
    });
  });
  it("groups by top dir, two segments under src/, (root) for root files", () => {
    expect(groupOf("src/components/a/b.tsx")).toBe("src/components");
    expect(groupOf("src/main.ts")).toBe("src");
    expect(groupOf("README.md")).toBe("(root)");
    expect(groupFiles(parseNameStatus(out))).toEqual([
      { group: "src/components", files: 2 },
      { group: "(root)", files: 1 },
      { group: "islands", files: 1 },
      { group: "sections", files: 1 },
    ]);
  });
  it("empty diff is an empty list", () => {
    expect(parseNameStatus("")).toEqual([]);
  });
});

describe("resolveDriftInputs", () => {
  const sha = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const state = (o: Record<string, unknown> = {}) => ({
    source: {
      kind: "deco-fresh",
      repo: "/src",
      snapshot: { sha },
      reconciledTo: null,
      ...o,
    },
  });
  it("uses the snapshot when reconciledTo is null", () => {
    expect(resolveDriftInputs(state(), {})).toEqual({
      source: "/src",
      base: sha,
      baseFrom: "snapshot",
    });
  });
  it("reconciledTo wins over snapshot", () => {
    expect(resolveDriftInputs(state({ reconciledTo: { sha: sha2 } }), {})).toMatchObject({
      base: sha2,
      baseFrom: "reconciledTo",
    });
  });
  it("flags override the file", () => {
    expect(resolveDriftInputs(state(), { source: "/other", base: sha2 })).toEqual({
      source: "/other",
      base: sha2,
      baseFrom: "flag",
    });
  });
  it("no state and no flags is an error, not a default", () => {
    expect(resolveDriftInputs(null, {})).toMatchObject({ error: { code: "no_state" } });
  });
  it("no snapshot and no reconciledTo is no_base", () => {
    expect(resolveDriftInputs(state({ snapshot: null }), {})).toMatchObject({
      error: { code: "no_base" },
    });
  });
  it("live-only and missing repo are errors", () => {
    expect(resolveDriftInputs(state({ kind: "live-only" }), {})).toMatchObject({
      error: { code: "live_only" },
    });
    expect(resolveDriftInputs(state({ repo: null }), {})).toMatchObject({
      error: { code: "no_source" },
    });
  });
  it("rejects a base that is not a SHA (flag-shaped or a ref)", () => {
    expect(resolveDriftInputs(state(), { base: "--output=/tmp/x" })).toMatchObject({
      error: { code: "bad_base" },
    });
    expect(resolveDriftInputs(state(), { base: "main" })).toMatchObject({
      error: { code: "bad_base" },
    });
  });
});

const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();

describe("drift against real git repos", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let origin: string;
  let work: string; // pushes to origin (the "source team")
  let src: string; // the clone being measured
  let base: string;

  const commit = (files: Record<string, string>, msg: string) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(work, p)), { recursive: true });
      writeFileSync(join(work, p), c);
    }
    g(work, "add", "-A");
    g(work, "commit", "-m", msg);
    g(work, "push", "origin", "HEAD:main");
  };

  beforeEach(() => {
    tmp = makeTmpDir();
    origin = join(tmp.path, "origin.git");
    work = join(tmp.path, "work");
    src = join(tmp.path, "src");
    g(tmp.path, "init", "--bare", "-b", "main", origin);
    g(tmp.path, "clone", origin, work);
    g(work, "checkout", "-b", "main");
    commit({ "sections/Hero.tsx": "v1" }, "initial");
    g(tmp.path, "clone", origin, src);
    base = g(src, "rev-parse", "HEAD");
    // The fixture must have produced a real commit, or "no drift" below would pass vacuously.
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    expect(g(src, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
  });
  afterEach(() => tmp.cleanup());

  const run = (extra: Partial<Parameters<typeof runDrift>[0]> = {}) =>
    runDrift({ source: src, base, ...extra });

  it("no new commits -> exit 0, commits 0", () => {
    const r = run() as DriftReport;
    expect(r.commits).toBe(0);
    expect(r.fetched).toBe(true);
    expect(driftCommand({ source: src, base, json: true })).toBe(0);
  });

  it("N new commits -> exit 1 with count, list and groups (fetch picks them up)", () => {
    commit({ "sections/Hero.tsx": "v2", "src/components/My Card.tsx": "x" }, "one");
    commit({ "islands/Cart.tsx": "x" }, "two");
    const shaBefore = g(src, "rev-parse", "HEAD");
    const r = run() as DriftReport;
    expect(r.commits).toBe(2);
    expect(r.commitList.map((c) => c.subject)).toEqual(["two", "one"]);
    expect(r.head.sha).toBe(g(origin, "rev-parse", "main"));
    expect(r.files.map((f) => f.path).sort()).toEqual([
      "islands/Cart.tsx",
      "sections/Hero.tsx",
      "src/components/My Card.tsx",
    ]);
    expect(r.groups.map((x) => x.group).sort()).toEqual(["islands", "sections", "src/components"]);
    expect(r.baseFrom).toBe("flag");
    expect(driftCommand({ source: src, base, json: true })).toBe(1);
    // Read-only toward the working tree: HEAD did not move.
    expect(g(src, "rev-parse", "HEAD")).toBe(shaBefore);
  });

  it("--no-fetch does not see commits that are only on origin", () => {
    commit({ "a.txt": "x" }, "one");
    const r = run({ fetch: false }) as DriftReport;
    expect(r.commits).toBe(0);
    expect(r.fetched).toBe(false);
  });

  it("commits touching only .deco/ -> exit 0", () => {
    commit({ ".deco/blocks/x.json": "{}" }, "cms publish");
    expect(g(origin, "rev-list", "--count", `${base}..main`)).toBe("1");
    const r = run() as DriftReport;
    expect(r.commits).toBe(0);
    expect(driftCommand({ source: src, base, json: true })).toBe(0);
  });

  it("renames are reported with oldPath", () => {
    g(work, "mv", "sections/Hero.tsx", "sections/Banner.tsx");
    g(work, "commit", "-am", "rename");
    g(work, "push", "origin", "HEAD:main");
    const r = run() as DriftReport;
    expect(r.files).toEqual([
      { path: "sections/Banner.tsx", oldPath: "sections/Hero.tsx", status: "R", group: "sections" },
    ]);
  });

  it("unknown base sha -> exit 2", () => {
    const r = run({ base: "f".repeat(40) });
    expect(r).toMatchObject({ error: { code: "base_not_found" } });
    expect(driftCommand({ source: src, base: "f".repeat(40), json: true })).toBe(2);
  });

  it("not a git repo -> exit 2", () => {
    const dir = join(tmp.path, "plain");
    mkdirSync(dir);
    expect(runDrift({ source: dir, base })).toMatchObject({ error: { code: "not_a_repo" } });
    expect(runDrift({ source: join(tmp.path, "missing"), base })).toMatchObject({
      error: { code: "not_a_repo" },
    });
  });

  it("no upstream -> exit 2, even though the repo and base are fine", () => {
    g(src, "branch", "--unset-upstream");
    expect(run()).toMatchObject({ error: { code: "no_upstream" } });
    expect(driftCommand({ source: src, base, json: true })).toBe(2);
  });

  it("fetch failure -> exit 2 unless --no-fetch", () => {
    g(src, "remote", "set-url", "origin", join(tmp.path, "gone.git"));
    expect(run()).toMatchObject({ error: { code: "fetch_failed" } });
    expect((run({ fetch: false }) as DriftReport).commits).toBe(0);
  });

  it("base that is not an ancestor of head -> exit 2", () => {
    g(src, "checkout", "-q", "-b", "side");
    writeFileSync(join(src, "side.txt"), "x");
    g(src, "add", "-A");
    g(src, "commit", "-m", "side");
    const side = g(src, "rev-parse", "HEAD");
    expect(runDrift({ source: src, base: side, fetch: false, head: "origin/main" })).toMatchObject({
      error: { code: "base_not_ancestor" },
    });
  });

  it("reads source and base from the state file and never rewrites it", () => {
    commit({ "a.txt": "x" }, "one");
    const statePath = join(tmp.path, "migration.json");
    const body = `${JSON.stringify({ source: { kind: "deco-fresh", repo: src, snapshot: { sha: base }, reconciledTo: null } }, null, 2)}\n`;
    writeFileSync(statePath, body);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(driftCommand({ state: statePath, json: true })).toBe(1);
    const out = JSON.parse(log.mock.calls[0]?.[0] as string) as DriftReport;
    log.mockRestore();
    expect(out.baseFrom).toBe("snapshot");
    expect(out.commits).toBe(1);
    expect(readFileSync(statePath, "utf8")).toBe(body);
  });

  it("missing state file and no flags -> exit 2 with a JSON error", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(driftCommand({ state: join(tmp.path, "nope.json"), json: true })).toBe(2);
    expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toMatchObject({
      error: { code: "no_state" },
    });
    log.mockRestore();
  });
});
