import { describe, expect, it } from "vitest";
import { discoverPreviews } from "../../src/hub/previews.ts";

const root = "/home/u/mig/target/.parity/worktrees";
const state = {
  target: { dir: "/home/u/mig/target" },
  parity: { preview: "http://localhost:4310" },
  gates48: { pr: 49, branch: "fix/r9-a1-img" },
  gates: { "50": { pr: 51, branch: "fix/r9-b-ourstores" } },
};

describe("discoverPreviews", () => {
  it("labels main and PR worktrees, joins worktree to branch to PR, and ignores other processes", () => {
    const p = discoverPreviews({
      planDir: "/x/.parity",
      state,
      listeners: () => [
        { port: 4324, cwd: `${root}/fix-r9-a1-img` },
        { port: 4325, cwd: `${root}/main-ref/packages/site` },
        { port: 4326, cwd: `${root}/fix-r9-b-ourstores` },
        { port: 4399, cwd: "/home/u/somewhere/else" },
      ],
    });
    expect(p.map((x) => [x.label, x.url])).toEqual([
      ["main", "http://127.0.0.1:4325"],
      ["PR #51 · fix-r9-b-ourstores", "http://127.0.0.1:4326"],
      ["PR #49 · fix-r9-a1-img", "http://127.0.0.1:4324"],
      ["candidate (configured)", "http://localhost:4310"],
    ]);
  });
  it("a worktree with no gate keeps its own name; the configured cand is dropped when it is already discovered", () => {
    const p = discoverPreviews({
      planDir: "/x/.parity",
      state,
      candUrl: "http://127.0.0.1:4325",
      listeners: () => [{ port: 4325, cwd: `${root}/spike` }],
    });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ label: "spike", url: "http://127.0.0.1:4325" });
  });
  it("finds a Next target's previews outside 43xx; the newest round's main is main", () => {
    const p = discoverPreviews({
      planDir: "/x/.parity",
      state,
      listeners: () => [
        { port: 3310, cwd: `${root}/r4-main` },
        { port: 3168, cwd: `${root}/r9-main` },
        { port: 3175, cwd: `${root}/r10-backtotop-outage` },
      ],
    });
    expect(p).toHaveLength(4);
    expect(p.map((x) => [x.id, x.label, x.url])).toEqual([
      ["main", "main · r9", "http://127.0.0.1:3168"],
      ["r4-main", "main · r4", "http://127.0.0.1:3310"],
      ["r10-backtotop-outage", "r10-backtotop-outage", "http://127.0.0.1:3175"],
      ["cand", "candidate (configured)", "http://localhost:4310"],
    ]);
  });
  it("without /proc (macOS) it is just the configured candidate, not an error", () => {
    const p = discoverPreviews({ planDir: "/x/.parity", state, listeners: () => [] });
    expect(p.map((x) => x.id)).toEqual(["cand"]);
  });
});

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultPreview } from "../../../cockpit/src/lib/hub.ts";
import { readPreviews } from "../../src/hub/preview-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
describe("the preview of the migration's branch", () => {
  it("has a name a person can read, comes before a task's, and is the one opened", () => {
    const tmp = makeTmpDir("previews-site-");
    try {
      const wt = join(tmp.path, "worktrees");
      mkdirSync(wt, { recursive: true });
      const rec = (key: string, branch: string, dir: string) => ({ key, kind: "x", branch, port: 1, url: "", cwd: join(wt, dir), log: "", at: "" });
      writeFileSync(
        join(tmp.path, "previews.json"),
        JSON.stringify({ previews: [rec("branch:parity/migration", "parity/migration", "preview-branch-x"), rec("live", "parity/component-hero", "preview-live")] }),
      );
      const list = discoverPreviews({
        planDir: tmp.path,
        state: { target: { branch: "parity/migration" } },
        running: readPreviews(tmp.path),
        listeners: () => [
          { port: 1, cwd: join(wt, "component-hero-1") },
          { port: 2, cwd: join(wt, "preview-live") },
          { port: 3, cwd: join(wt, "preview-branch-x") },
        ],
      });
      expect(list.map((p) => [p.label, p.site ?? false])).toEqual([
        ["site da migração · parity/migration", true],
        ["component-hero-1", false],
        ["preview-live", false],
      ]);
      expect(defaultPreview([...list].reverse())?.url).toBe("http://127.0.0.1:3");
      expect(defaultPreview(list.map((p) => ({ ...p, up: !p.site })))?.label).toBe("component-hero-1");
    } finally {
      tmp.cleanup();
    }
  });
});

import { previewTracker } from "../../src/hub/previews.ts";
describe("previewTracker", () => {
  it("keeps a preview that stopped as down, and re-scans every call", async () => {
    let live = [
      { id: "main", label: "main", url: "http://127.0.0.1:4325", up: true },
      { id: "pr-49", label: "PR #49", url: "http://127.0.0.1:4324", pr: 49, up: true },
    ];
    const t = previewTracker(
      () => live.map((p) => ({ ...p })),
      async () => true,
    );
    expect((await t.rescan()).map((p) => p.up)).toEqual([true, true]);
    live = [live[1]!];
    const after = await t.rescan();
    expect(after.map((p) => [p.id, p.up])).toEqual([
      ["pr-49", true],
      ["main", false],
    ]);
    expect(t.origins()).toContain("127.0.0.1:4325"); // still allow-listed: a stopped preview is a message, not a 403
  });
});
