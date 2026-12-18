import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { overview } from "../../src/hub/data.ts";
import { sessionsView } from "../../src/hub/sessions.ts";
import { belongsTo, unpublishedIn } from "../../src/hub/unpublished.ts";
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

  it("lists a local-only commit and uncommitted changes; a clean, pushed or removed worktree is not listed", () => {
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

    const list = unpublishedIn(dir);
    expect(list).toHaveLength(2); // floor: the exact names below would pass over an empty read
    expect(list).toEqual([
      { worktree: "fix-a1", branch: "fix/a1", ahead: 0, dirty: 1 },
      { worktree: "port-header", branch: "port/header", ahead: 1, dirty: 0 },
    ]);
  });

  it("the overview carries it, minus worktrees a running agent is still working in", () => {
    const wip = wt("port-header", "port/header");
    writeFileSync(join(wip, "h.txt"), "x");
    git(wip, "add", "-A");
    git(wip, "commit", "-q", "-m", "wip");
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
      sessionsView(events, now, w)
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
});
