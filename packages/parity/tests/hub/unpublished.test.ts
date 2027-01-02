import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { overview } from "../../src/hub/data.ts";
import { sessionsView } from "../../src/hub/sessions.ts";
import {
  belongsTo,
  refreshUnpublished,
  unpublishedIn,
  unpublishedRead,
} from "../../src/hub/unpublished.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@e.x",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@e.x",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, ...a], { env, stdio: "pipe" }).toString();

describe("unpublished work in the agents' worktrees", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let repo: string;
  let dir: string;
  const wt = (name: string, branch: string) => {
    git(
      repo,
      "worktree",
      "add",
      "-q",
      "-b",
      branch,
      join(repo, ".parity", "worktrees", name),
      "main",
    );
    return join(repo, ".parity", "worktrees", name);
  };
  beforeEach(() => {
    tmp = makeTmpDir("unpublished-");
    repo = join(tmp.path, "repo");
    const origin = join(tmp.path, "origin.git");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", origin], { env });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    dir = join(repo, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "porting", target: { dir: repo } }),
    );
    writeFileSync(join(repo, ".gitignore"), ".parity/\n");
  });
  afterEach(() => tmp.cleanup());

  it("lists a local-only commit and uncommitted changes; a clean, pushed or removed worktree is not listed", async () => {
    const wip = wt("port-header", "port/header");
    writeFileSync(join(wip, "h.txt"), "x");
    git(wip, "add", "-A");
    git(wip, "commit", "-q", "-m", "wip");
    const dirty = wt("fix-a1", "fix/a1");
    writeFileSync(join(dirty, "a.txt"), "changed");
    wt("clean", "fix/clean");
    const pushed = wt("pushed", "fix/pushed");
    writeFileSync(join(pushed, "p.txt"), "p");
    git(pushed, "add", "-A");
    git(pushed, "commit", "-q", "-m", "p");
    git(pushed, "push", "-q", "origin", "fix/pushed");
    const gone = wt("gone", "fix/gone");
    writeFileSync(join(gone, "g.txt"), "g");
    git(gone, "add", "-A");
    git(gone, "commit", "-q", "-m", "g");
    rmSync(gone, { recursive: true, force: true });

    const list = await unpublishedIn(dir);
    expect(list).toHaveLength(2); // floor: the exact names below would pass over an empty read
    expect(list).toEqual([
      { worktree: "fix-a1", branch: "fix/a1", ahead: 0, dirty: 1 },
      { worktree: "port-header", branch: "port/header", ahead: 1, dirty: 0 },
    ]);
  });

  it("does not count what the agent's sandbox and parity leave, and does count a real change", async () => {
    const at = wt("port-slot-0", "port/hero");
    for (const f of ["package-lock.json", ".yarnrc"]) writeFileSync(join(at, f), "");
    mkdirSync(join(at, ".parity", "logs"), { recursive: true });
    writeFileSync(join(at, ".parity", "logs", "x.log"), "x");
    expect(await unpublishedIn(dir)).toEqual([]);
    writeFileSync(join(at, ".yarnrc"), "registry x"); // one with something in it is somebody's
    writeFileSync(join(at, "b.txt"), "");
    expect(await unpublishedIn(dir)).toEqual([
      { worktree: "port-slot-0", branch: "port/hero", ahead: 0, dirty: 2 },
    ]);
  });

  it("credits a slot's worktree to the newest agent in it, not to each one that used it", () => {
    const t0 = Date.parse("2026-01-01T10:00:00Z");
    const ev = (min: number, type: string, id: string): MigrationEvent => ({
      ...{ ts: new Date(t0 + min * 60_000).toISOString(), type, id, agent: "parity:porter" },
      worktree: "/x/.parity/worktrees/port-slot-0",
    });
    const w = { worktree: "port-slot-0", branch: "port/b", ahead: 0, dirty: 3 };
    const left = (events: MigrationEvent[], at: number) =>
      sessionsView(events, t0 + at * 60_000, { items: [w], readAt: "x" })
        .groups.flatMap((g) => g.entries)
        .filter((e) => e.agent === "parity:porter")
        .map((e) => [e.state, e.unpublished?.length ?? 0]);
    const first = [ev(0, "agent-start", "d-1"), ev(1, "agent-stop", "d-1")];
    const second = [ev(2, "agent-start", "d-2")];
    expect(left(first, 2)).toEqual([["finished", 1]]);
    // The second one works there now: nothing in it is the first one's.
    expect(left([...first, ...second], 3).map((x) => x[1])).toEqual([0, 0]);
    const ended = left([...first, ...second, ev(4, "agent-stop", "d-2")], 5);
    expect(ended.map((x) => x[1]).sort()).toEqual([0, 1]);
  });

  it("the overview carries it, minus worktrees a running agent is still working in", async () => {
    const wip = wt("port-header", "port/header");
    writeFileSync(join(wip, "h.txt"), "x");
    git(wip, "add", "-A");
    git(wip, "commit", "-q", "-m", "wip");
    await refreshUnpublished(dir);
    expect(overview(dir).unpublished).toHaveLength(1);
    const events = [
      {
        ts: new Date().toISOString(),
        type: "agent-start",
        agent: "porter",
        id: "a",
        component: "Header",
        session: "s",
      },
    ];
    writeFileSync(
      join(dir, "events.jsonl"),
      `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    expect(overview(dir).unpublished).toEqual([]); // 15 s cache is per hub process; a fresh dir key is not reused below
  });

  it("an agent that stopped is shown its own worktree's unpublished work; a running one is not, and an unrelated one never", () => {
    const w = [{ worktree: "port-header", branch: "port/header", ahead: 1, dirty: 0 }];
    expect(belongsTo(w[0]!, { component: "Header" })).toBe(true);
    expect(belongsTo(w[0]!, { component: "Footer" })).toBe(false);
    expect(belongsTo(w[0]!, {})).toBe(false);
    const now = Date.now();
    const iso = (m: number) => new Date(now - m * 60_000).toISOString();
    const ev = (m: number, o: Record<string, unknown>) => ({ ts: iso(m), ...o }) as MigrationEvent;
    const stopped = [
      ev(30, { type: "agent-start", agent: "porter", id: "a", component: "Header", session: "s" }),
      ev(20, { type: "agent-stop", agent: "porter", id: "a", ok: false }),
    ];
    const entry = (events: MigrationEvent[]) =>
      sessionsView(events, now, { items: w, readAt: null })
        .groups.flatMap((g) => g.entries)
        .find((e) => e.role === "porter");
    expect(entry(stopped)?.unpublished).toEqual(w);
    const running = [
      ev(30, { type: "agent-start", agent: "porter", id: "a", component: "Header", session: "s" }),
    ];
    expect(entry(running)?.state).toBe("running");
    expect(entry(running)?.unpublished).toBeUndefined();
    const other = [
      ev(30, { type: "agent-start", agent: "porter", id: "b", component: "Footer", session: "s" }),
      ev(20, { type: "agent-stop", agent: "porter", id: "b", ok: false }),
    ];
    expect(entry(other)?.unpublished).toBeUndefined();
  });

  it("matches an agent to its worktree exactly: the recorded path decides, the name fallback is not a substring", () => {
    const w = (worktree: string, branch: string) => ({ worktree, branch, ahead: 1, dirty: 0 });
    // The dispatch said where it worked: that worktree, and no other one with a similar name.
    expect(
      belongsTo(w("fix-header-2", "fix/header-2"), {
        component: "header",
        worktree: "~/t/.parity/worktrees/port-header",
      }),
    ).toBe(false);
    expect(
      belongsTo(w("port-header", "port/header"), {
        component: "other",
        worktree: "~/t/.parity/worktrees/port-header",
      }),
    ).toBe(true);
    // Old logs: whole name (role prefix allowed), never a substring.
    expect(belongsTo(w("port-header", "port/header"), { component: "Header" })).toBe(true);
    expect(belongsTo(w("fix-header-2", "fix/header-2"), { component: "header" })).toBe(false);
    expect(belongsTo(w("header-footer", "port/header-footer"), { component: "header" })).toBe(
      false,
    );
    expect(belongsTo(w("port-header", "port/header"), { card: "ab" })).toBe(false); // too short to mean anything
  });

  it("never blocks a request: the first poll answers at once with nothing, the refresh fills the next", async () => {
    const wip = wt("port-header", "port/header");
    writeFileSync(join(wip, "h.txt"), "x");
    git(wip, "add", "-A");
    git(wip, "commit", "-q", "-m", "wip");
    // Not read yet: synchronous (git has not even been asked), and MARKED so "[]" is never taken for "none".
    expect(unpublishedRead(dir)).toEqual({ items: [], readAt: null });
    const first = sessionsView([], Date.now(), unpublishedRead(dir));
    expect(first.unpublishedReadAt).toBeNull();
    expect(overview(dir).unpublishedReadAt).toBeNull();
    await refreshUnpublished(dir);
    const read = unpublishedRead(dir);
    expect(read.items).toHaveLength(1);
    expect(read.readAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(sessionsView([], Date.now(), read).unpublishedReadAt).toBe(read.readAt);
    expect(overview(dir).unpublishedReadAt).toBe(read.readAt);
  });

  it("reads every worktree with --no-optional-locks, so it never takes an agent's index.lock", async () => {
    const wip = wt("port-header", "port/header");
    writeFileSync(join(wip, "h.txt"), "x");
    const bin = join(tmp.path, "bin");
    mkdirSync(bin);
    const log = join(tmp.path, "git-calls.log");
    const real = execFileSync("which", ["git"]).toString().trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> "${log}"\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    // macOS checks an executable the first time it runs, one at a time for the whole machine (about 300 ms each):
    // behind ten others it passes the reader's 3 s limit, and the worktree reads as torn. Paid here, with no limit.
    execFileSync(join(bin, "git"), ["--version"]);
    rmSync(log);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      expect(await unpublishedIn(dir)).toHaveLength(1);
    } finally {
      process.env.PATH = path;
    }
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    expect(calls.length).toBeGreaterThanOrEqual(2); // floor: status and rev-list both went through the wrapper
    for (const c of calls) expect(c).toContain("--no-optional-locks");
  });

  const cache = (info: Record<string, unknown>) =>
    writeFileSync(
      join(dir, "pr-state.json"),
      JSON.stringify({ prs: { "41": { at: Date.now(), info: { number: 41, ...info } } } }),
    );

  /** A fix/a1 worktree with one local commit and a gate naming PR 41, and the PR cache saying what the hub last saw of it. */
  const merged = (pr: { state: string; headSha?: string }, hook = true) => {
    const wip = wt("fix-a1", "fix/a1");
    writeFileSync(join(wip, "h.txt"), "x");
    git(wip, "add", "-A");
    git(wip, "commit", "-q", "-m", "wip");
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        phase: "fix",
        target: { dir: repo },
        gates: { a1: { branch: "fix/a1", pr: 41 } },
      }),
    );
    if (hook)
      writeFileSync(
        join(dir, "events.jsonl"),
        `${JSON.stringify({ ts: new Date().toISOString(), type: "pr-merged", pr: 41 })}\n`,
      );
    writeFileSync(
      join(dir, "pr-state.json"),
      JSON.stringify({ prs: { "41": { at: Date.now(), info: { number: 41, ...pr } } } }),
    );
    return wip;
  };

  // Each case is its own migration dir: the hub keeps a PR's settled state in memory, so one dir cannot replay three situations.
  it("a merge known only from the hook (no head to compare) cannot clear a worktree", async () => {
    merged({ state: "merged" });
    expect(await unpublishedIn(dir)).toHaveLength(1);
  });

  it("an open PR clears nothing, whatever its head", async () => {
    const wip = merged({ state: "open" }, false);
    cache({ state: "open", headSha: git(wip, "rev-parse", "HEAD").trim() });
    expect(await unpublishedIn(dir)).toHaveLength(1);
  });

  it("a merged PR clears its worktree at the PR's last head, but not a commit made after the merge", async () => {
    const wip = merged({ state: "merged" }, false);
    cache({ state: "merged", headSha: git(wip, "rev-parse", "HEAD").trim() });
    expect(await unpublishedIn(dir)).toEqual([]); // squash-merged, nothing since: the work is on main
    writeFileSync(join(wip, "after.txt"), "y");
    git(wip, "add", "-A");
    git(wip, "commit", "-q", "-m", "after the merge");
    expect(await unpublishedIn(dir)).toEqual([
      { worktree: "fix-a1", branch: "fix/a1", ahead: 2, dirty: 0 },
    ]);
  });

  it("a merged PR's worktree with uncommitted files stays listed, even at the PR's head", async () => {
    const wip = merged({ state: "merged" }, false);
    cache({ state: "merged", headSha: git(wip, "rev-parse", "HEAD").trim() });
    expect(await unpublishedIn(dir)).toEqual([]);
    writeFileSync(join(wip, "scratch.txt"), "z");
    expect(await unpublishedIn(dir)).toEqual([
      { worktree: "fix-a1", branch: "fix/a1", ahead: 1, dirty: 1 },
    ]);
  });

  it("the name fallback strips only known role prefixes: footer is not header-footer, header is fwup-header", () => {
    const w = (worktree: string, branch: string) => ({ worktree, branch, ahead: 1, dirty: 0 });
    expect(belongsTo(w("header-footer", "port/header-footer"), { component: "footer" })).toBe(
      false,
    );
    expect(belongsTo(w("port-header-footer", "port/header-footer"), { component: "footer" })).toBe(
      false,
    );
    expect(belongsTo(w("fwup-header", "fwup/header"), { component: "header" })).toBe(true);
    expect(belongsTo(w("port-footer", "port/footer"), { component: "footer" })).toBe(true);
    expect(
      belongsTo(w("header-footer", "port/header-footer"), { component: "header-footer" }),
    ).toBe(true);
  });
});
