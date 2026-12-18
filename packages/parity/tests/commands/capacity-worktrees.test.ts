import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fetchPrs } from "../../src/commands/capacity-strays.ts";
import type { PrHead } from "../../src/commands/capacity-strays.ts";
import {
  type Verdict,
  type WorktreeFacts,
  parseWorktreeList,
  planWorktrees,
  readRound,
  reapWorktrees,
} from "../../src/commands/capacity-worktrees.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// Removing a worktree is irreversible, so the subject here is the ways it must NOT happen. Every
// "keep" below is a case that would lose work, or judge something that is not ours to judge.

const wt = (name: string, o: Partial<WorktreeFacts> = {}): WorktreeFacts => ({
  name,
  path: `/t/.parity/worktrees/${name}`,
  branch: `fix/${name}`,
  locked: false,
  dirty: false,
  ...o,
});
const pr = (branch: string, state: string): PrHead => ({ headRefName: branch, state });
const plan = (
  w: WorktreeFacts,
  prs: PrHead[] | null,
  round: number | null = 11,
  published: boolean | null = true,
) => planWorktrees([w], prs, round, () => published)[0] as Verdict;

describe("planWorktrees: a branch worktree", () => {
  it("is removed when its PR merged, or closed, and none is open", () => {
    expect(plan(wt("a"), [pr("fix/a", "MERGED")])).toMatchObject({
      remove: true,
      reason: "PR merged",
    });
    expect(plan(wt("a"), [pr("fix/a", "CLOSED")])).toMatchObject({
      remove: true,
      reason: "PR closed",
    });
    // A name reused after a closed attempt, then merged: merged wins.
    expect(plan(wt("a"), [pr("fix/a", "CLOSED"), pr("fix/a", "MERGED")])).toMatchObject({
      reason: "PR merged",
    });
  });

  // The false-positive floor: each row must keep.
  const keeps: Array<
    [string, WorktreeFacts, PrHead[] | null, number | null, boolean | null, string]
  > = [
    ["open PR", wt("a"), [pr("fix/a", "OPEN")], 11, true, "PR open"],
    [
      "a name reused for a new open PR after a merged one",
      wt("a"),
      [pr("fix/a", "MERGED"), pr("fix/a", "OPEN")],
      11,
      true,
      "PR open",
    ],
    ["no PR yet (work in progress)", wt("a"), [pr("fix/other", "MERGED")], 11, true, "no PR yet"],
    ["PR list unreadable (gh down)", wt("a"), null, 11, true, "PR list unreadable"],
    [
      "uncommitted changes",
      wt("a", { dirty: true }),
      [pr("fix/a", "MERGED")],
      11,
      true,
      "uncommitted changes",
    ],
    [
      "git status unreadable",
      wt("a", { dirty: null }),
      [pr("fix/a", "MERGED")],
      11,
      true,
      "could not read git status",
    ],
    ["locked", wt("a", { locked: true }), [pr("fix/a", "MERGED")], 11, true, "locked"],
    ["commits no remote has", wt("a"), [pr("fix/a", "MERGED")], 11, false, "unpublished commits"],
    [
      "publication unknown",
      wt("a"),
      [pr("fix/a", "MERGED")],
      11,
      null,
      "could not tell whether its commits are published",
    ],
    [
      "the default branch",
      wt("m", { branch: "main" }),
      [pr("main", "MERGED")],
      11,
      true,
      "default branch",
    ],
  ];
  it.each(keeps)("keeps: %s", (_n, w, prs, round, pub, reason) => {
    expect(plan(w, prs, round, pub)).toMatchObject({ remove: false, reason });
  });
  it("covers the keep cases it claims to (floor)", () => {
    expect(keeps.length).toBeGreaterThanOrEqual(10);
  });
});

describe("planWorktrees: round previews (detached rN-main)", () => {
  const prev = (n: number) => wt(`r${n}-main`, { branch: null });
  it("removes a preview of an earlier round", () => {
    expect(plan(prev(9), [])).toMatchObject({ remove: true });
  });
  it("never removes the active round's preview, nor a later one", () => {
    expect(plan(prev(11), [])).toMatchObject({
      remove: false,
      reason: "preview of the active round (r11)",
    });
    expect(plan(prev(12), [])).toMatchObject({ remove: false });
  });
  it("compares rounds as numbers (r9 is earlier than r11, not later)", () => {
    expect(plan(prev(9), [], 11).remove).toBe(true);
    expect(plan(prev(100), [], 11).remove).toBe(false);
  });
  it("keeps every preview when the current round cannot be read", () => {
    expect(plan(prev(4), [], null)).toMatchObject({
      remove: false,
      reason: "current round unknown",
    });
  });
  it("leaves any other detached worktree alone", () => {
    expect(plan(wt("v8", { branch: null }), [])).toMatchObject({
      remove: false,
      reason: "detached, not a round preview",
    });
    expect(plan(wt("r9-main-copy", { branch: null }), [])).toMatchObject({ remove: false });
  });
  it("a round-named worktree that carries a branch is judged by its PR, not as a preview", () => {
    expect(plan(wt("r3-main", { branch: "fix/r3-main" }), [])).toMatchObject({
      remove: false,
      reason: "no PR yet",
    });
  });
  it("keeps a preview whose commit no remote has", () => {
    expect(plan(prev(4), [], 11, false)).toMatchObject({
      remove: false,
      reason: "unpublished commits",
    });
  });
});

describe("parseWorktreeList", () => {
  const porcelain = [
    "worktree /t\nHEAD aaa\nbranch refs/heads/main",
    "worktree /t/.parity/worktrees/a\nHEAD bbb\nbranch refs/heads/fix/a",
    "worktree /t/.parity/worktrees/r9-main\nHEAD ccc\ndetached",
    "worktree /t/.parity/worktrees/g\nHEAD ddd\nbranch refs/heads/fix/g\nlocked reason",
    "worktree /elsewhere/x\nHEAD eee\nbranch refs/heads/fix/x",
  ].join("\n\n");
  it("skips the main checkout and anything outside the root; reads branch, detached and locked", () => {
    const l = parseWorktreeList(porcelain, "/t/.parity/worktrees");
    expect(l.map((w) => [w.name, w.branch, w.locked, w.head])).toEqual([
      ["a", "fix/a", false, "bbb"],
      ["r9-main", null, false, "ccc"],
      ["g", "fix/g", true, "ddd"],
    ]);
  });
});

describe("reapWorktrees (mocked processes)", () => {
  const ROOT = "/t/.parity/worktrees";
  const porcelain = [
    "worktree /t\nHEAD aaa\nbranch refs/heads/main",
    `worktree ${ROOT}/merged\nHEAD m1\nbranch refs/heads/fix/m`,
    `worktree ${ROOT}/open\nHEAD o1\nbranch refs/heads/fix/o`,
    `worktree ${ROOT}/r4-main\nHEAD p1\ndetached`,
  ].join("\n\n");
  const prs: PrHead[] = [pr("fix/m", "MERGED"), pr("fix/o", "OPEN")];

  function harness(
    over: {
      cwds?: string | null;
      listen?: string | null;
      alive?: Set<number>;
      refuse?: boolean;
      ps?: string;
    } = {},
  ) {
    const log: string[] = [];
    const timeouts: (number | undefined)[] = [];
    const gone = new Set<string>();
    const alive = over.alive ?? new Set<number>();
    const run = (cmd: string, args: string[], _cwd?: string, timeoutMs?: number): string | null => {
      if (cmd === "git" && args.includes("list")) return porcelain;
      if (cmd === "git" && args.includes("status")) return "";
      if (cmd === "git" && args.includes("rev-list")) return "";
      if (cmd === "git" && args.includes("remove")) {
        log.push(`remove ${args.at(-1)}`);
        timeouts.push(timeoutMs);
        if (!over.refuse) gone.add(args.at(-1) as string);
        return "";
      }
      if (cmd === "ps") return over.ps ?? "300 200\n200 100\n100 1\n";
      if (cmd === "lsof")
        return args.includes("-iTCP")
          ? over.listen === undefined
            ? ""
            : over.listen
          : over.cwds === undefined
            ? ""
            : over.cwds;
      return null;
    };
    const kill = (pid: number, sig: string) => {
      log.push(`${sig} ${pid}`);
      if (sig === "SIGKILL") alive.delete(pid);
    };
    const base = {
      dir: "/t",
      prs,
      round: 11,
      pid: 300,
      kill: kill as never,
      alive: (p: number) => alive.has(p),
      wait: () => {},
      exists: (p: string) => !gone.has(p),
      list: () => ["merged", "open", "r4-main", "notwt", "server.pid"],
    };
    return { run, base, log, timeouts };
  }

  const rec = (pid: number, cmd: string, cwd: string) => `p${pid}\nc${cmd}\nn${cwd}\n`;
  const lis = (pid: number) => `p${pid}\ncnode\nn*:3000\n`;

  it("stops the server, what it spawned and the wrappers above it, THEN removes; other worktrees are untouched", () => {
    const h = harness({
      // 10 = the listener, 11 = its child, 9 = the `sh -c` wrapper above it; 20 serves the open PR's tree.
      ps: "300 200 parity\n200 100 bash\n100 1 claude\n10 9 node next start\n11 10 sh helper\n9 1 sh -c next start\n20 1 node\n30 1 node\n",
      listen: lis(10) + lis(20) + lis(30),
      cwds:
        rec(10, "node", `${ROOT}/merged`) +
        rec(11, "sh", `${ROOT}/merged/app`) +
        rec(9, "sh", `${ROOT}/merged`) +
        rec(20, "node", `${ROOT}/open`) +
        rec(30, "node", `${ROOT}/r4-main`) +
        rec(40, "node", "/t"),
    });
    const r = reapWorktrees(h.run, h.base);
    expect(r.removed.map((w) => w.name)).toEqual(["merged", "r4-main"]);
    expect(h.log).toEqual([
      "SIGTERM 10",
      "SIGTERM 11",
      "SIGTERM 9",
      `remove ${ROOT}/merged`,
      "SIGTERM 30",
      `remove ${ROOT}/r4-main`,
    ]);
    expect(r.kept.map((w) => [w.name, w.reason])).toEqual([["open", "PR open"]]);
  });

  it("gives `git worktree remove` a long timeout: a 1 GB node_modules outlives the 5 s probe default", () => {
    const h = harness();
    reapWorktrees(h.run, h.base);
    expect(h.timeouts.length).toBe(2);
    for (const t of h.timeouts) expect(t).toBeGreaterThanOrEqual(60_000);
  });

  it("keeps every doomed worktree when the process cwds cannot be read (null is not 'nobody there')", () => {
    const h = harness({ cwds: null });
    const r = reapWorktrees(h.run, h.base);
    expect(r.removed).toEqual([]);
    expect(h.log).toEqual([]);
    expect(
      r.kept.filter((w) => w.reason === "could not read process cwds").map((w) => w.name),
    ).toEqual(["merged", "r4-main"]);
  });

  // False-positive fixtures: anything inside that is not a server of this tree keeps the tree.
  it.each([
    ["the user's shell", rec(12, "zsh", `${ROOT}/merged`), "in use by pid 12 (zsh)"],
    ["an editor", rec(12, "Code Helper", `${ROOT}/merged/src`), "in use by pid 12 (Code Helper)"],
    ["another agent's Bash", rec(12, "bash", `${ROOT}/merged`), "in use by pid 12 (bash)"],
    // `claude` runs as `node` here: only its not being a server (or a wrapper of one) protects it.
    [
      "a claude session shown as node",
      rec(12, "node", `${ROOT}/merged`),
      "in use by pid 12 (node)",
    ],
  ])("keeps the worktree, and signals nothing, when %s is inside it", (_n, cwds, reason) => {
    const h = harness({ cwds, ps: "300 200\n200 100\n100 1\n12 1\n" });
    const r = reapWorktrees(h.run, h.base);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toBe(reason);
    expect(h.log).not.toContain(`remove ${ROOT}/merged`);
    expect(r.removed.map((w) => w.name)).not.toContain("merged");
    expect(h.log.filter((l) => l.startsWith("SIG"))).toEqual([]);
  });

  it("does not take a wrapper that is not directly above a server (a shell between them breaks the chain)", () => {
    const h = harness({
      ps: "300 200\n200 100\n100 1\n10 8\n8 7\n7 1\n",
      listen: lis(10),
      cwds:
        rec(10, "node", `${ROOT}/merged`) +
        rec(8, "zsh", `${ROOT}/merged`) +
        rec(7, "node", `${ROOT}/merged`),
    });
    const r = reapWorktrees(h.run, h.base);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toBe("in use by pid 8 (zsh)");
    expect(h.log.filter((l) => l.startsWith("SIG"))).toEqual([]);
  });

  it("does not climb from a server through `sh -c` into the claude session (shown as node) that started it", () => {
    const h = harness({
      ps: "300 200 parity\n200 100 bash\n100 1 claude\n10 8 node next start\n8 7 sh -c next start\n7 1 node /usr/local/bin/claude\n",
      listen: lis(10),
      cwds:
        rec(10, "node", `${ROOT}/merged`) +
        rec(8, "sh", `${ROOT}/merged`) +
        rec(7, "node", `${ROOT}/merged`),
    });
    const r = reapWorktrees(h.run, h.base);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toBe("in use by pid 7 (node)");
    expect(h.log.filter((l) => l.startsWith("SIG"))).toEqual([]);
    expect(h.log).not.toContain(`remove ${ROOT}/merged`);
  });

  it("does not take a `sh -c` wrapper that also holds something that is not going to die", () => {
    const h = harness({
      ps: "300 200 parity\n200 100 bash\n100 1 claude\n10 8 node next start\n8 1 sh -c next start\n13 8 vim notes\n",
      listen: lis(10),
      cwds:
        rec(10, "node", `${ROOT}/merged`) +
        rec(8, "sh", `${ROOT}/merged`) +
        rec(13, "vim", `${ROOT}/merged`),
    });
    const r = reapWorktrees(h.run, h.base);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toMatch(/^in use by pid (8|13) /);
    expect(h.log.filter((l) => l.startsWith("SIG"))).toEqual([]);
  });

  it("never signals this process or its ancestors, and keeps the tree they stand in", () => {
    const h = harness({
      listen: lis(10),
      ps: "300 200\n200 100\n100 1\n10 1\n",
      cwds: rec(300, "parity", `${ROOT}/merged`) + rec(10, "node", `${ROOT}/merged`),
    });
    const r = reapWorktrees(h.run, h.base);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toBe("in use by pid 300 (parity)");
    expect(h.log.filter((l) => l.startsWith("SIG"))).toEqual([]);
  });

  it("escalates to SIGKILL for a server that ignored SIGTERM, before removing", () => {
    const h = harness({
      listen: lis(10),
      ps: "300 200\n200 100\n100 1\n10 1\n",
      cwds: rec(10, "node", `${ROOT}/merged`),
      alive: new Set([10]),
    });
    reapWorktrees(h.run, h.base);
    expect(h.log.slice(0, 3)).toEqual(["SIGTERM 10", "SIGKILL 10", `remove ${ROOT}/merged`]);
  });

  it("keeps the tree when a server survives even SIGKILL (cannot be removed from under it)", () => {
    const h = harness({
      listen: lis(10),
      ps: "300 200\n200 100\n100 1\n10 1\n",
      cwds: rec(10, "node", `${ROOT}/merged`),
      alive: new Set([10]),
    });
    h.base.alive = () => true;
    const r = reapWorktrees(h.run, h.base);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toBe("in use by pid 10 (node)");
    expect(h.log.some((l) => l === `remove ${ROOT}/merged`)).toBe(false);
  });

  it("--dry-run lists what it would do and does nothing", () => {
    const h = harness({
      listen: lis(10),
      ps: "300 200\n200 100\n100 1\n10 1\n",
      cwds: rec(10, "node", `${ROOT}/merged`),
    });
    const r = reapWorktrees(h.run, { ...h.base, dryRun: true });
    expect(r.removed).toMatchObject([{ name: "merged", killed: [10] }, { name: "r4-main" }]);
    expect(h.log).toEqual([]);
  });

  it("a removal git refuses is reported as kept, not as removed", () => {
    const h = harness({ refuse: true });
    const r = reapWorktrees(h.run, h.base);
    expect(r.removed).toEqual([]);
    expect(r.kept.find((w) => w.name === "merged")?.reason).toBe("git refused to remove it");
  });

  it("with the PR list unreadable it removes no branch worktree (round previews need no PR)", () => {
    const h = harness();
    const r = reapWorktrees(h.run, { ...h.base, prs: null });
    expect(r.removed.map((w) => w.name)).toEqual(["r4-main"]);
  });

  it("reports what under the root git does not know, and deletes none of it", () => {
    const h = harness();
    expect(reapWorktrees(h.run, h.base).notWorktrees).toEqual(["notwt", "server.pid"]);
    expect(h.log.some((l) => l.includes("notwt"))).toBe(false);
  });

  it("is unknown, not clean, when git cannot list worktrees", () => {
    expect(reapWorktrees(() => null, { ...harness().base })).toMatchObject({
      status: "unknown",
      removed: [],
      kept: [],
    });
  });
});

describe("readRound", () => {
  const t = makeTmpDir("round-");
  afterEach(() => t.cleanup());
  it("reads an integer round and is null for anything else", () => {
    mkdirSync(join(t.path, ".parity"));
    expect(readRound(t.path)).toBeNull();
    writeFileSync(join(t.path, ".parity", "migration.json"), '{"round":11}');
    expect(readRound(t.path)).toBe(11);
    writeFileSync(join(t.path, ".parity", "migration.json"), '{"round":"11"}');
    expect(readRound(t.path)).toBeNull();
  });
});

describe("reapWorktrees against real git", () => {
  const t = makeTmpDir("reap-git-");
  afterEach(() => t.cleanup());
  const git = (cwd: string, ...a: string[]) =>
    execFileSync("git", a, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  // Real git and real files; `lsof` answers "no process" so nothing real is ever signalled.
  const run = (cmd: string, args: string[]) => {
    if (cmd === "lsof") return "";
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  };

  it(
    "removes a squash-merged clean worktree (remote branch deleted) and keeps dirty, unpublished and open ones",
    { timeout: 60_000 },
    () => {
      const origin = join(t.path, "origin.git");
      const repo = join(t.path, "repo");
      mkdirSync(origin);
      git(origin, "init", "-q", "--bare");
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "remote", "add", "origin", origin);
      git(repo, "commit", "-q", "--allow-empty", "-m", "init");
      git(repo, "push", "-q", "origin", "main");
      const heads: Record<string, string> = {};
      for (const n of ["merged", "dirty", "unpub", "open"]) {
        git(repo, "worktree", "add", "-q", join(".parity", "worktrees", n), "-b", `fix/${n}`);
        const w = join(repo, ".parity", "worktrees", n);
        writeFileSync(join(w, "f"), n);
        git(w, "add", "f");
        git(w, "commit", "-q", "-m", n);
        git(w, "push", "-q", "origin", `fix/${n}`);
        heads[n] = git(w, "rev-parse", "HEAD").trim();
      }
      // The merge deleted these remote branches, so only the PR's own head commit proves they were published.
      git(repo, "push", "-q", "origin", "--delete", "fix/merged", "fix/dirty", "fix/unpub");
      writeFileSync(join(repo, ".parity", "worktrees", "dirty", "f"), "edited");
      const u = join(repo, ".parity", "worktrees", "unpub");
      writeFileSync(join(u, "g"), "local only");
      git(u, "add", "g");
      git(u, "commit", "-q", "-m", "never pushed");

      const prs: PrHead[] = [
        { headRefName: "fix/merged", state: "MERGED", headRefOid: heads.merged },
        { headRefName: "fix/dirty", state: "MERGED", headRefOid: heads.dirty },
        { headRefName: "fix/unpub", state: "MERGED", headRefOid: heads.unpub },
        { headRefName: "fix/open", state: "OPEN", headRefOid: heads.open },
      ];
      const r = reapWorktrees(run, { dir: repo, prs, round: 5 });
      expect(r.removed.map((w) => w.name)).toEqual(["merged"]);
      expect(existsSync(join(repo, ".parity", "worktrees", "merged"))).toBe(false);
      expect(Object.fromEntries(r.kept.map((w) => [w.name, w.reason]))).toEqual({
        dirty: "uncommitted changes",
        unpub: "unpublished commits",
        open: "PR open",
      });
      for (const n of ["dirty", "unpub", "open"])
        expect(existsSync(join(repo, ".parity", "worktrees", n))).toBe(true);
    },
  );
});

describe("fetchPrs", () => {
  it("drops fork PRs: a branch name reused by a fork says nothing about our worktree", () => {
    const run = () =>
      JSON.stringify([
        { headRefName: "fix/a", state: "MERGED", isCrossRepository: true },
        { headRefName: "fix/b", state: "MERGED", isCrossRepository: false },
      ]);
    expect(fetchPrs(run, "/t").prs?.map((p) => p.headRefName)).toEqual(["fix/b"]);
  });
});
