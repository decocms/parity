import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git } from "../../src/hub/dispatch-git.ts";
import { type GitAccess, gitChildEnv, withGitAccess } from "../../src/hub/org-git.ts";
import { ghCall, setGhRunner } from "../../src/hub/pr-state.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const A = { token: "github_pat_RECOGNIZABLE_OF_A" };
const B = { token: "github_pat_RECOGNIZABLE_OF_B" };
const OPERATOR = "gho_RECOGNIZABLE_OF_THE_OPERATOR";

let tmp: ReturnType<typeof makeTmpDir>;
/** Where the fake `gh` and `git` write the environment they were started with, one file per run. */
let seen: string;
let repo: string;

beforeEach(() => {
  setGhRunner();
  tmp = makeTmpDir("org-git-");
  seen = join(tmp.path, "seen");
  const bin = join(tmp.path, "bin");
  mkdirSync(seen);
  mkdirSync(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const dump = `env > '${seen}'/"$(basename "$0")-$$"`;
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${dump}\necho '[]'\n`, { mode: 0o755 });
  // Nothing reaches a network: what talks to a remote is recorded and answered here, the rest is git.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncase " $* " in *" ls-remote "*|*" push "*|*" fetch "*) ${dump}; exit 0;; esac\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );
  repo = join(tmp.path, "repo");
  mkdirSync(repo);
  execFileSync(realGit, ["init", "-q", repo]);
  execFileSync(realGit, [
    "-C",
    repo,
    "remote",
    "add",
    "origin",
    "https://github.com/acme/shop.git",
  ]);
  // The operator's own logins, all of them in the hub's environment.
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("GH_TOKEN", OPERATOR);
  vi.stubEnv("GITHUB_TOKEN", OPERATOR);
  vi.stubEnv("SSH_AUTH_SOCK", "/tmp/operator-agent");
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "credential.helper");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "!operator-keychain");
});
afterEach(() => {
  vi.unstubAllEnvs();
  setGhRunner();
  tmp.cleanup();
});

/** Every recorded run: which program, and its environment. */
const runs = () =>
  readdirSync(seen).map((f) => {
    const env = Object.fromEntries(
      readFileSync(join(seen, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    return { bin: f.split("-")[0] as string, env };
  });

/** What the hub does for a migration: a PR lookup, and the remote calls around a dispatch. */
const work = async () => {
  await ghCall(["pr", "list", "--repo", "acme/shop"], repo);
  for (const args of [
    ["fetch", "-q", "origin"],
    ["ls-remote", "--symref", "origin", "HEAD"],
    ["push", "origin", "HEAD:refs/heads/x"],
  ]) {
    const r = await git(repo, args);
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
  }
};

describe("the hub's own git and gh for a signed-in organization's migration", () => {
  it("two organizations at once: each child has its organization's token and none of the operator's logins", async () => {
    await Promise.all([withGitAccess(() => A, work), withGitAccess(() => B, work)]);
    const all = runs();
    // 1 gh + 3 git per organization: the assertions below compare something.
    expect(all.length).toBe(8);
    for (const [org, token] of [
      [A, "github_pat_RECOGNIZABLE_OF_A"],
      [B, "github_pat_RECOGNIZABLE_OF_B"],
    ] as const) {
      const mine = all.filter((r) => r.env.GH_TOKEN === token);
      expect(mine.map((r) => r.bin).sort(), JSON.stringify(org)).toEqual([
        "gh",
        "git",
        "git",
        "git",
      ]);
      for (const { env } of mine) {
        expect(JSON.stringify(env)).not.toContain(OPERATOR);
        expect(env).not.toHaveProperty("GITHUB_TOKEN");
        expect(env).not.toHaveProperty("SSH_AUTH_SOCK");
        expect(JSON.stringify(env)).not.toContain("operator-keychain");
        expect(env.GIT_SSH_COMMAND).toBe("false");
      }
      const other = token.endsWith("A")
        ? "github_pat_RECOGNIZABLE_OF_B"
        : "github_pat_RECOGNIZABLE_OF_A";
      for (const { env } of mine) expect(JSON.stringify(env)).not.toContain(other);
    }
    // git answers github.com from `gh`, which reads that token, and from no helper of the machine's.
    const gitEnv = all.find((r) => r.bin === "git")?.env ?? {};
    const config = Array.from({ length: Number(gitEnv.GIT_CONFIG_COUNT) }, (_, i) => [
      gitEnv[`GIT_CONFIG_KEY_${i}`],
      gitEnv[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(config).toContainEqual(["credential.helper", ""]);
    expect(config).toContainEqual([
      "credential.https://github.com.helper",
      "!gh auth git-credential",
    ]);
  });

  it("an organization with no GitHub credential: every call fails with the reason, and none starts", async () => {
    const none = () => ({ error: "a organização não tem credencial do GitHub" });
    await withGitAccess(none, async () => {
      await expect(ghCall(["pr", "list"], repo)).rejects.toThrow(/credencial do GitHub/);
      for (const args of [
        ["fetch", "origin"],
        ["push", "origin", "HEAD:refs/heads/x"],
      ])
        expect(await git(repo, args)).toEqual({
          ok: false,
          out: "",
          err: expect.stringContaining("credencial do GitHub"),
        });
    });
    expect(runs()).toEqual([]);
  });

  it("settings the agent could have planted get no token, not even the organization's", async () => {
    execFileSync("git", ["-C", repo, "config", "credential.helper", "!planted"]);
    await withGitAccess(
      () => A,
      async () => expect((await git(repo, ["push", "origin", "HEAD:x"])).ok).toBe(true),
    );
    const [run] = runs();
    expect(run?.env).not.toHaveProperty("GH_TOKEN");
    expect(JSON.stringify(run?.env)).not.toContain(OPERATOR);
  });

  it("without sign-in nothing changes: no scope, the hub's own environment", async () => {
    await work();
    const all = runs();
    expect(all.length).toBe(4);
    for (const { env } of all) expect(env.GH_TOKEN).toBe(OPERATOR);
    expect(gitChildEnv({ GH_TOKEN: OPERATOR })).toEqual({ GH_TOKEN: OPERATOR });
    // `withGitAccess(undefined)` is the same as no scope.
    expect(withGitAccess(undefined, () => gitChildEnv({ GH_TOKEN: OPERATOR }))).toEqual({
      GH_TOKEN: OPERATOR,
    });
  });

  it("a credential removed while a scope is open stops being used at the next call", async () => {
    let now: GitAccess = A;
    let opened = 0;
    await withGitAccess(
      () => {
        opened++;
        return now;
      },
      async () => {
        expect(opened).toBe(0);
        expect(gitChildEnv({}).GH_TOKEN).toBe(A.token);
        now = B;
        expect(gitChildEnv({}).GH_TOKEN).toBe(B.token);
        now = { error: "removed" };
        expect(() => gitChildEnv({})).toThrow("removed");
      },
    );
  });
});
