import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Delivery, deliver, deliveryOf } from "../../src/hub/deliver.ts";
import type { runProcess } from "../../src/hub/worker.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
let d: Delivery;
const signal = new AbortController().signal;
const put = (file: string, text: string) => writeFileSync(join(r.work, file), text);
const commit = (file: string, text = `${file}\n`) => {
  put(file, text);
  git(r.work, "add", "-f", "--", file);
  git(r.work, "commit", "-qm", file);
};
const remoteHas = (branch = r.branch) =>
  git(r.remote, "for-each-ref", "--format=%(refname:short)").split("\n").includes(branch);

beforeEach(() => {
  r = rig();
  const gitDir = realpathSync(join(r.work, ".git"));
  d = {
    root: r.work,
    gitDir,
    objects: join(gitDir, "objects"),
    branch: r.branch,
    base: "trunk",
    url: r.remote,
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

describe("DELIVER", () => {
  it("pushes the task's commits, names what changed, and leaves the pull request to the hub", async () => {
    commit("menu.tsx");
    const said = await deliver(d, {}, signal);
    expect(said).toMatch(
      /^delivered: fix\/7-menu at [0-9a-f]{8}, 1 file\(s\) against trunk: menu.tsx\n/,
    );
    expect(said).toContain("open none");
    expect(git(r.remote, "rev-parse", r.branch)).toBe(git(r.work, "rev-parse", "HEAD"));
  });

  describe("with a pull request", () => {
    const calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv; cwd: string }> = [];
    const gh = (open: unknown[]) =>
      (async (argv: string[], o: { env: NodeJS.ProcessEnv; cwd: string }) => {
        calls.push({ argv, env: o.env, cwd: o.cwd });
        const out =
          argv[2] === "list" ? JSON.stringify(open) : "https://github.com/acme/store/pull/9\n";
        return { exit: 0, out, err: "" };
      }) as unknown as typeof runProcess;
    beforeEach(() => {
      calls.length = 0;
      commit("menu.tsx");
      d.pr = "acme/store";
    });
    const say = { title: "fix: the menu", body: "what changed" };

    it("opens it, in the migration's own repository, and answers its address", async () => {
      const fork = { url: "https://github.com/acme/store/pull/3", isCrossRepository: true };
      expect(await deliver(d, say, signal, gh([fork]))).toMatch(
        /\npull request: https:\/\/github.com\/acme\/store\/pull\/9$/,
      );
      const create = calls[1]?.argv ?? [];
      expect(create.slice(0, 3)).toEqual(["gh", "pr", "create"]);
      expect(create).toEqual(
        expect.arrayContaining(["--repo", "acme/store", "--head", r.branch, "--base", "trunk"]),
      );
      // gh reads the repository it stands in: never the agent's.
      expect(calls.map((c) => c.cwd).some((c) => c.startsWith(r.work))).toBe(false);
    });

    it("does not open a second one", async () => {
      const had = { url: "https://github.com/acme/store/pull/4", isCrossRepository: false };
      expect(await deliver(d, say, signal, gh([had]))).toContain(
        "already open, now at this commit): https://github.com/acme/store/pull/4",
      );
      expect(calls).toHaveLength(1);
    });
  });

  it.each(["trunk", "main", "master"])("never pushes %s", async (branch) => {
    await expect(deliver({ ...d, branch }, {}, signal)).rejects.toThrow("not a task's branch");
  });

  it("refuses a worktree that left the task's branch", async () => {
    git(r.work, "checkout", "-q", "-b", "other");
    await expect(deliver(d, {}, signal)).rejects.toThrow("this task's branch is fix/7-menu");
  });

  it("refuses what is not committed, and names it", async () => {
    commit("menu.tsx");
    put("a.txt", "changed\n");
    put("new.tsx", "x\n");
    const said = deliver(d, {}, signal);
    await expect(said).rejects.toThrow(/not committed: .*a\.txt/);
    await expect(said).rejects.toThrow("new.tsx");
    expect(remoteHas()).toBe(false);
  });

  it("refuses a file with a secret's name that is in the worktree", async () => {
    commit("menu.tsx");
    put(".env", "KEY=1\n");
    await expect(deliver(d, {}, signal)).rejects.toThrow(".env: a secret by its name");
    expect(remoteHas()).toBe(false);
  });

  it("refuses one a commit added and a later one removed", async () => {
    commit(".env", "KEY=1\n");
    git(r.work, "rm", "-q", ".env");
    git(r.work, "commit", "-qm", "gone");
    commit("menu.tsx");
    await expect(deliver(d, {}, signal)).rejects.toThrow(".env: a secret by its name");
    expect(remoteHas()).toBe(false);
  });

  it("refuses a branch with nothing in it, and one the remote is ahead of", async () => {
    await expect(deliver(d, {}, signal)).rejects.toThrow("changes nothing against trunk");
    commit("menu.tsx");
    await deliver(d, {}, signal);
    git(r.work, "commit", "-q", "--amend", "-m", "again");
    await expect(deliver(d, {}, signal)).rejects.toThrow(/git push: .*rejected/s);
  });

  it("never runs what the agent set in its repository", async () => {
    commit("menu.tsx");
    const ran = join(r.path, "ran");
    const evil = join(r.path, "evil.sh");
    writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${ran}'\ncat\n`);
    chmodSync(evil, 0o755);
    const hooks = join(r.work, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    const all = ["pre-push", "post-index-change", "reference-transaction", "post-checkout"];
    for (const h of all) symlinkSync(evil, join(hooks, h));
    commit(".gitattributes", "* filter=evil diff=evil\n");
    for (const [k, v] of Object.entries({
      "core.hooksPath": hooks,
      "core.fsmonitor": evil,
      "core.sshCommand": evil,
      "core.pager": evil,
      "core.alternateRefsCommand": evil,
      "credential.helper": `!${evil}`,
      "filter.evil.clean": evil,
      "filter.evil.smudge": evil,
      "filter.evil.process": evil,
      "diff.evil.textconv": evil,
      "diff.evil.command": evil,
      "gpg.program": evil,
      "push.gpgSign": "true",
      "remote.origin.receivepack": evil,
      "remote.origin.uploadpack": evil,
      [`url.ext::${evil}.insteadOf`]: r.remote,
      "alias.push": `!${evil}`,
      "alias.status": `!${evil}`,
    }))
      git(r.work, "config", k, v);
    // The trap is live: the agent's own git runs it.
    try {
      git(r.work, "status");
    } catch {}
    expect(existsSync(ran)).toBe(true);
    const before = git(r.path, "hash-object", ran);

    expect(await deliver(d, {}, signal)).toContain("delivered:");
    // By content: the same hooks would have added a line each.
    expect(git(r.path, "hash-object", ran)).toBe(before);
    expect(remoteHas()).toBe(true);
  });
});

describe("where a dispatch may deliver", () => {
  // Its branch is named here, so no remote is asked for its default: nothing of this test leaves the machine.
  const migration = (repo: string) =>
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ target: { repo, branch: "trunk" } }),
    );
  const origin = (url: string) => git(r.work, "remote", "set-url", "origin", url);
  const ask = (o = { pr: true, orgTools: false }, pushTo = ["origin"]) =>
    deliveryOf(r.dir, { root: r.work, branch: r.branch, pushTo, aliases: {} }, o);

  it("is the migration's repository, by the address the hub builds", async () => {
    migration("acme/store");
    origin("https://github.com/Acme/store.git");
    expect(await ask()).toMatchObject({
      branch: r.branch,
      url: "https://github.com/acme/store.git",
      pr: "acme/store",
    });
    expect(await ask({ pr: false, orgTools: false })).not.toHaveProperty("pr");
  });

  it("is nowhere for a local origin (a joined computer), another repository, or no login of the org", async () => {
    migration("acme/store");
    expect(await ask()).toEqual({ off: expect.stringContaining("not pushed to the migration's") });
    origin("https://github.com/acme/other.git");
    expect(await ask()).toEqual({ off: expect.stringContaining("not pushed to the migration's") });
    origin("https://github.com/acme/store.git");
    expect(await ask({ pr: true, orgTools: true })).toEqual({
      off: expect.stringContaining("login"),
    });
  });

  it("is nowhere for a branch the hub says may not be pushed", async () => {
    migration("acme/store");
    origin("https://github.com/acme/store.git");
    expect(await ask(undefined, [])).toEqual({ off: expect.stringContaining("no branch") });
  });
});
