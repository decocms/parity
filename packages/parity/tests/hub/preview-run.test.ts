import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureBranchPreview,
  ensurePreview,
  isOurs,
  keyOfTask,
  localPreviewOff,
  previewPlaceFree,
  previewWithRoom,
  readPreviews,
  recipeOf,
  reservePreview,
  stopPreview,
  stopPreviews,
} from "../../src/hub/preview-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("whether the hub serves a run's previews, and how", () => {
  const state = (o: object) => ({ conventions: { packageManager: "bun" }, ...o });

  it("a target whose host deploys each push keeps that deploy", () => {
    expect(
      localPreviewOff(state({ target: { platform: "tanstack-deco", hosting: "start" } })),
    ).toMatch(/host deploys/);
    expect(localPreviewOff(state({ target: { platform: "faststore-v4" } }))).toMatch(
      /host deploys/,
    );
    // Hosting kept out of the contract: nothing deploys it, so the hub does.
    expect(
      localPreviewOff(state({ target: { platform: "tanstack-deco", hosting: "end" } })),
    ).toBeNull();
    expect(localPreviewOff(state({ target: { platform: "faststore-deco-file" } }))).toBeNull();
  });

  it("says why it does not, instead of serving something else", () => {
    expect(localPreviewOff({ target: { platform: "faststore-deco-file" } })).toMatch(
      /packageManager/,
    );
    expect(localPreviewOff(state({ target: { platform: "acme-stack" } }))).toMatch(
      /no registered target/,
    );
    expect(localPreviewOff(null)).toMatch(/no registered target/);
  });

  it("the commands come from the adapter and the checkout's scripts: a production build, on loopback", () => {
    const t = makeTmpDir();
    try {
      const write = (scripts: object) =>
        writeFileSync(join(t.path, "package.json"), JSON.stringify({ scripts }));
      write({ build: "next build", start: "next start", dev: "next dev" });
      const r = recipeOf(state({ target: { platform: "faststore-deco-file" } }), t.path);
      if ("reason" in r) throw new Error(r.reason);
      expect([r.install, r.build, r.start(4100)]).toEqual([
        ["bun", "install"],
        ["bun", "run", "build"],
        ["node_modules/.bin/next", "start", "--port", "4100", "--hostname", "127.0.0.1"],
      ]);
      // The deco Next template's own scripts: its build generates the content before `next build` runs.
      write({ build: "yarn generate && next build --webpack", start: "next start" });
      expect(
        recipeOf(state({ target: { platform: "faststore-deco-file" } }), t.path),
      ).toMatchObject({ build: ["bun", "run", "build"] });
      // A build that only names it is not one.
      write({ build: "node scripts/next-build.js", start: "next start" });
      expect(
        recipeOf(state({ target: { platform: "faststore-deco-file" } }), t.path),
      ).toMatchObject({ reason: expect.stringMatching(/build script/) });
      // A start script it does not recognise is a reason, never a dev server.
      write({ build: "next build", start: "node server.js", dev: "next dev" });
      expect(
        recipeOf(state({ target: { platform: "faststore-deco-file" } }), t.path),
      ).toMatchObject({
        reason: expect.stringMatching(/start script/),
      });
      write({ build: "bun run generate && vite build", preview: "vite preview" });
      const v = recipeOf(state({ target: { platform: "tanstack-deco" } }), t.path);
      if ("reason" in v) throw new Error(v.reason);
      expect(v.start(4200)).toContain("--strictPort");
      expect(v.start(4200)).toContain("127.0.0.1");
    } finally {
      t.cleanup();
    }
  });
});

describe("a process is stopped only when it is ours", () => {
  let t: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    t = makeTmpDir();
  });
  afterEach(() => t.cleanup());

  it("a live pid running elsewhere is someone else's: its record goes, the process stays", async () => {
    const dir = t.path;
    const rec = await reservePreview(dir, { key: keyOfTask("parity/x"), kind: "task" });
    // This very process: alive, and not in the preview's directory.
    writeFileSync(
      join(dir, "previews.json"),
      JSON.stringify({ previews: [{ ...rec, pid: process.pid, sha: "abc1234" }] }),
    );
    expect(isOurs({ pid: process.pid, cwd: rec.cwd })).toBe(false);
    expect(isOurs({ pid: process.pid, cwd: process.cwd() })).toBe(true);
    // The system names a cwd with its links resolved: a project reached through one is still ours.
    symlinkSync(process.cwd(), join(dir, "link"));
    expect(isOurs({ pid: process.pid, cwd: join(dir, "link") })).toBe(true);
    expect(await stopPreviews(dir)).toEqual([]);
    expect(alive(process.pid)).toBe(true);
    expect(readPreviews(dir)).toEqual([]);
  });
});

// A target that builds and serves in a second, with no dependency: `npm install` runs its postinstall, which puts
// a stand-in `next` where the adapter looks for it.
const FAKE_NEXT = `#!/usr/bin/env node
const fs = require("node:fs");
const [cmd, ...a] = process.argv.slice(2);
if (cmd === "build") {
  if (fs.existsSync("BREAK")) { console.error("boom: the build broke"); process.exit(1); }
  process.exit(0);
}
const port = Number(a[a.indexOf("--port") + 1]);
const host = a[a.indexOf("--hostname") + 1];
if (fs.existsSync("NEVER")) setInterval(() => {}, 1000);
else {
  // Slow after its first answer: up, and behind on a loaded machine.
  let n = 0;
  const slow = fs.existsSync("SLOW");
  require("node:http").createServer((q, r) => setTimeout(() => r.end(fs.readFileSync("VERSION", "utf8")), slow && n++ ? 4000 : 0)).listen(port, host);
}
`;
const hasNpm = (() => {
  try {
    execFileSync("npm", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("a step that has to have a preview", () => {
  const served = { url: "http://127.0.0.1:2/", sha: "b".repeat(40), log: "", reused: false };
  const o = { key: "task:b", kind: "task", sha: served.sha, repoDir: "/nowhere" } as const;
  const rec = (key: string) => ({
    ...{ key, kind: "task", port: 1, url: "http://127.0.0.1:1/", pid: 2 ** 22 - 7 },
    ...{ cwd: "/nowhere", log: "", at: "2026-01-01T00:00:00.000Z" },
  });
  /** Full while more than `places` previews are on record. */
  const house = (dir: string, places: number) => async () =>
    readPreviews(dir).length < places ? served : { refused: "4 previews already run", full: true };
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("preview-room-");
    writeFileSync(
      join(tmp.path, "previews.json"),
      JSON.stringify({ previews: [rec("task:busy"), rec("task:idle")] }),
    );
  });
  afterEach(() => tmp.cleanup());

  it("takes the place of one nobody works on, and never of one in use", async () => {
    const room = { idle: () => ["task:b", "task:idle"], wait: async () => {}, tries: 5 };
    expect(await previewWithRoom(tmp.path, o, room, house(tmp.path, 2))).toEqual(served);
    expect(readPreviews(tmp.path).map((p) => p.key)).toEqual(["task:busy"]);
  });

  it("with none idle it waits for a place, and only so long", async () => {
    let waits = 0;
    const wait = async () => {
      if (++waits === 3) writeFileSync(join(tmp.path, "previews.json"), '{"previews": []}');
    };
    const room = { idle: () => [], wait, tries: 5 };
    expect(await previewWithRoom(tmp.path, o, room, house(tmp.path, 2))).toEqual(served);
    expect(waits).toBe(3);
    expect(
      await previewWithRoom(tmp.path, o, { ...room, tries: 2 }, house(tmp.path, 0)),
    ).toMatchObject({ full: true });
  });

  it("a place is given before the dispatch: a reservation holds one built or not, a person's live one does not", () => {
    const at = (previews: object[]) => {
      writeFileSync(join(tmp.path, "previews.json"), JSON.stringify({ previews }));
      writeFileSync(
        join(tmp.path, "migration.json"),
        JSON.stringify({ budget: { maxPreviews: 2 } }),
      );
      return previewPlaceFree(tmp.path);
    };
    const reserved = { ...rec("task:reserved"), pid: undefined };
    expect(at([rec("task:busy")])).toBe(true);
    expect(at([rec("task:busy"), reserved])).toBe(false);
    expect(at([rec("task:busy"), { ...rec("live"), kind: "live" }])).toBe(true);
    expect(at([])).toBe(true);
  });

  it("any other refusal is the answer at once", async () => {
    const wait = async () => {
      throw new Error("it must not wait");
    };
    const no = { refused: "no recipe" };
    const room = { idle: () => ["task:idle"], wait, tries: 5 };
    expect(await previewWithRoom(tmp.path, o, room, async () => no)).toEqual(no);
    expect(readPreviews(tmp.path)).toHaveLength(2);
  });
});

describe.skipIf(!hasNpm)("a preview of one commit", () => {
  let t: ReturnType<typeof makeTmpDir>;
  let repo: string;
  let dir: string;
  const g = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
    g("add", "-A");
    g("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "c");
    return g("rev-parse", "HEAD");
  };
  const key = keyOfTask("parity/port-1-x");
  const ensure = (sha: string, readyMs = 20_000) =>
    ensurePreview(dir, { key, kind: "task", sha, repoDir: repo, readyMs, admits: () => true });

  beforeEach(() => {
    t = makeTmpDir();
    repo = t.path;
    dir = join(repo, ".parity");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        target: { platform: "faststore-deco-file" },
        conventions: { packageManager: "npm" },
      }),
    );
    g("init", "-q");
    commit({
      ".gitignore": ".parity\nnode_modules\n",
      "fake-next.js": FAKE_NEXT,
      "setup.js":
        // An install told "production" leaves the devDependencies out, and a real build then has nothing to run.
        'if(process.env.NODE_ENV==="production")process.exit(1);const fs=require("node:fs");fs.mkdirSync("node_modules/.bin",{recursive:true});fs.copyFileSync("fake-next.js","node_modules/.bin/next");fs.chmodSync("node_modules/.bin/next",0o755);',
      "package.json": JSON.stringify({
        name: "acme",
        private: true,
        scripts: { build: "next build", start: "next start", postinstall: "node setup.js" },
      }),
      VERSION: "one",
    });
  });
  afterEach(async () => {
    await stopPreviews(dir);
    t.cleanup();
  });

  it("serves its commit, reuses it, and refreshes on the same URL when the commit moves, never a second server", async () => {
    const first = await ensure(g("rev-parse", "HEAD"));
    if (!("url" in first)) throw new Error(JSON.stringify(first));
    expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await (await fetch(first.url)).text()).toBe("one");
    const pid = readPreviews(dir)[0]?.pid as number;
    expect(alive(pid)).toBe(true);

    expect(await ensure(g("rev-parse", "HEAD"))).toMatchObject({ url: first.url, reused: true });

    const two = commit({ VERSION: "two" });
    const second = await ensure(two);
    expect(second).toMatchObject({ url: first.url, sha: two, reused: false });
    expect(await (await fetch(first.url)).text()).toBe("two");
    expect(alive(pid)).toBe(false);
    // One record, naming the commit it serves: what QA reads to know it measures the commit under review.
    expect(readPreviews(dir).map((p) => [p.key, p.sha])).toEqual([[key, two]]);

    const at = readPreviews(dir)[0]?.cwd as string;
    expect(existsSync(at)).toBe(true);
    expect(await stopPreview(dir, key)).toBe(true);
    await expect(fetch(first.url)).rejects.toThrow();
    // Its checkout goes too, and the same task can be served again.
    expect(existsSync(at)).toBe(false);
    expect(await ensure(two)).toMatchObject({ sha: two, reused: false });
  }, 90_000);

  it("a build that fails is the author's finding, with its log's end", async () => {
    const got = await ensure(commit({ BREAK: "1" }));
    expect(got).toMatchObject({ failed: expect.stringContaining("boom: the build broke") });
    expect(readPreviews(dir)[0]?.pid).toBeUndefined();
  }, 90_000);

  it("a server that never answers fails at its deadline, and its process group is gone", async () => {
    const got = await ensure(commit({ NEVER: "1" }), 3_000);
    expect(got).toMatchObject({ failed: expect.stringMatching(/did not answer/) });
    const out = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
    expect(out.split("\n").filter((l) => l.includes(join(dir, "worktrees")))).toEqual([]);
  }, 90_000);

  it("the migration branch's preview is the candidate, recorded where a deployed one is; a person's URL is kept", async () => {
    const origin = join(t.path, "..", `${t.path.split("/").at(-1)}-origin.git`);
    execFileSync("git", ["init", "-q", "--bare", origin]);
    try {
      g("remote", "add", "origin", origin);
      g("push", "-q", "origin", "HEAD:refs/heads/migration");
      const state = (o: object) =>
        writeFileSync(
          join(dir, "migration.json"),
          JSON.stringify({
            target: { platform: "faststore-deco-file", branch: "migration" },
            conventions: { packageManager: "npm" },
            ...o,
          }),
        );
      const read = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
      state({ parity: { preview: "https://cand.example.com" } });
      expect(await ensureBranchPreview(dir, { repoDir: repo, admits: () => true })).toEqual({
        refused: "a preview URL is recorded",
      });
      expect(read().parity.preview).toBe("https://cand.example.com");
      state({});
      const got = await ensureBranchPreview(dir, { repoDir: repo, admits: () => true });
      if (!("url" in got)) throw new Error(JSON.stringify(got));
      expect(read().parity).toEqual({
        preview: got.url,
        previewSha: g("rev-parse", "HEAD"),
        previewBy: "hub",
      });
      expect(await (await fetch(got.url)).text()).toBe("one");
    } finally {
      execFileSync("rm", ["-rf", origin]);
    }
  }, 90_000);

  it("a full machine refuses a preview beside another task's, never beside the branch's alone", async () => {
    const other = (kind: string) =>
      writeFileSync(
        join(dir, "previews.json"),
        JSON.stringify({ previews: [{ key: "other", kind, pid: 1 }] }),
      );
    const sha = commit({ BREAK: "1" });
    const full = () =>
      ensurePreview(dir, {
        ...{ key, kind: "task", sha, repoDir: repo, admits: () => false },
      });
    other("task");
    expect(await full()).toMatchObject({ refused: expect.stringMatching(/no room/), full: true });
    other("branch");
    // It went as far as the build, which this commit breaks.
    expect(await full()).toMatchObject({ failed: expect.any(String) });
  }, 90_000);

  it("a task's reservation is the place its agent was given: a full machine does not refuse it later", async () => {
    const sha = commit({ BREAK: "1" });
    await reservePreview(dir, { key, kind: "task", branch: "parity/port-1-x" });
    const others = [1, 2].map((n) => ({
      key: `other-${n}`,
      kind: "task",
      pid: 1,
      cwd: join(dir, "nowhere"),
    }));
    writeFileSync(
      join(dir, "previews.json"),
      JSON.stringify({ previews: [...readPreviews(dir), ...others] }),
    );
    const got = await ensurePreview(dir, {
      ...{ key, kind: "task", sha, repoDir: repo, admits: () => false },
    });
    // It went as far as the build (which this commit breaks): the agent does not wait on the other agents.
    expect(got).toMatchObject({ failed: expect.any(String) });
  }, 90_000);

  it("a preview that runs is refreshed on a full machine, and one that is slow to answer is not built again", async () => {
    const first = await ensure(commit({ SLOW: "1" }));
    if (!("url" in first)) throw new Error(JSON.stringify(first));
    const mine = readPreviews(dir)[0];
    const other = { key: "other", kind: "task", pid: 1, cwd: join(dir, "nowhere") };
    writeFileSync(join(dir, "previews.json"), JSON.stringify({ previews: [mine, other] }));
    const full = (sha: string) =>
      ensurePreview(dir, { ...{ key, kind: "task", sha, repoDir: repo, admits: () => false } });
    expect(await full(first.sha)).toMatchObject({ url: first.url, reused: true });
    expect(readPreviews(dir).find((p) => p.key === key)?.pid).toBe(mine?.pid);
    const two = commit({ VERSION: "two" });
    expect(await full(two)).toMatchObject({ url: first.url, sha: two, reused: false });
    // Stopped, it holds no place any more, and asks for one like the others.
    await stopPreview(dir, key);
    writeFileSync(join(dir, "previews.json"), JSON.stringify({ previews: [other] }));
    expect(await full(two)).toMatchObject({ full: true });
  }, 90_000);

  it("an agent's preview with no room takes the place of a person's live one, and says so", async () => {
    const sha = commit({ BREAK: "1" });
    const live = { key: "live", kind: "live", pid: 1, cwd: join(dir, "nowhere") };
    const other = { key: "other", kind: "task", pid: 1, cwd: join(dir, "nowhere") };
    writeFileSync(join(dir, "previews.json"), JSON.stringify({ previews: [live, other] }));
    const got = await ensurePreview(dir, {
      ...{ key, kind: "task", sha, repoDir: repo, admits: () => false },
    });
    // It went as far as the build (which this commit breaks) instead of being refused for no room.
    expect(got).toMatchObject({ failed: expect.any(String) });
    expect(readPreviews(dir).map((p) => p.key)).not.toContain("live");
    const said = readFileSync(join(dir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(said.filter((e) => e.type === "component-live")).toMatchObject([
      { state: "stopped", why: "agent-needed", for: key },
    ]);
    // A person's live preview never takes anyone's place the same way: with no room it is refused.
    writeFileSync(join(dir, "previews.json"), JSON.stringify({ previews: [other] }));
    const mine = await ensurePreview(dir, {
      ...{ key: "live", kind: "live", sha, repoDir: repo, admits: () => false },
    });
    expect(mine).toMatchObject({ refused: expect.stringMatching(/no room/) });
    expect(readPreviews(dir).map((p) => p.key)).toEqual(["other"]);
  }, 90_000);

  it("a commit that is not a commit starts nothing", async () => {
    expect(await ensure("not-a-sha")).toMatchObject({ refused: expect.any(String) });
  });
});
