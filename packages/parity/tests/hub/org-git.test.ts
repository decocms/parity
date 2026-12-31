import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, remoteToolsEnv, untrustedEnv } from "../../src/hub/dispatch-git.ts";
import {
  type GitAccess,
  forgetMachineSettings,
  gitChildEnv,
  withGitAccess,
} from "../../src/hub/org-git.ts";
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

describe("the machine's own git and gh files, for a signed-in organization's child", () => {
  /** The real git, not the fake one this file puts first on PATH. */
  const realGit = () =>
    execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
      env: { PATH: String(process.env.PATH).split(":").slice(1).join(":") },
    }).trim();
  let home: string;
  beforeEach(() => {
    // The operator's files: a login and helpers that must not reach the child, and what it needs to get out.
    home = join(tmp.path, "home");
    mkdirSync(join(home, "gh"), { recursive: true });
    writeFileSync(join(home, "gh", "hosts.yml"), `github.com:\n  oauth_token: ${OPERATOR}\n`);
    writeFileSync(
      join(home, ".gitconfig"),
      [
        "[user]\n\tname = Operator\n\temail = operator@example.com",
        "[http]\n\tproxy = http://proxy.example.com:3128\n\tsslCAInfo = /etc/ssl/acme-ca.pem",
        `[http "https://github.com/"]\n\textraHeader = Authorization: bearer ${OPERATOR}`,
        '[credential "https://github.com"]\n\thelper = !operator-keychain',
        '[url "https://mirror.example.com/"]\n\tinsteadOf = https://github.com/',
        "[core]\n\tsshCommand = ssh -i ~/.ssh/operator",
      ].join("\n"),
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GH_CONFIG_DIR", join(home, "gh"));
    forgetMachineSettings();
  });
  afterEach(() => forgetMachineSettings());

  it("git reads neither file and gh gets an empty directory; the proxy, the certificates and the author are kept", () => {
    const env = withGitAccess(
      () => A,
      () => gitChildEnv(process.env),
    );
    expect(env.GH_CONFIG_DIR).not.toBe(join(home, "gh"));
    expect(readdirSync(env.GH_CONFIG_DIR as string)).toEqual([]);
    // A login written into it by hand does not survive the next call.
    writeFileSync(
      join(env.GH_CONFIG_DIR as string, "hosts.yml"),
      `github.com:\n  oauth_token: ${OPERATOR}\n`,
    );
    withGitAccess(
      () => A,
      () => gitChildEnv(process.env),
    );
    expect(readdirSync(env.GH_CONFIG_DIR as string)).toEqual([]);
    const settings = execFileSync(realGit(), ["config", "--list"], {
      cwd: tmp.path,
      env,
      encoding: "utf8",
    });
    const keys = settings.split("\n").map((l) => l.slice(0, l.indexOf("=")));
    // Something was read: the comparisons below are about a list that holds what the child runs with.
    expect(keys.length).toBeGreaterThanOrEqual(8);
    expect(settings).toContain("user.name=Operator");
    expect(settings).toContain("http.proxy=http://proxy.example.com:3128");
    expect(settings).toContain("http.sslcainfo=/etc/ssl/acme-ca.pem");
    expect(settings).not.toContain(OPERATOR);
    expect(settings).not.toContain("operator-keychain");
    expect(settings).not.toContain("mirror.example.com");
    expect(settings).not.toContain("sshcommand");
    expect(settings).toContain("credential.https://github.com.helper=!gh auth git-credential");
  });

  it("what a session writes with `git config --global` is gone at the hub's next call", () => {
    // The launched session and the general chat get this file as their user file too (hub-accounts.ts,
    // `sessionTools`), and run git with bypassed permissions: what they write there is not the next call's.
    const call = () =>
      withGitAccess(
        () => A,
        () => gitChildEnv(process.env),
      );
    const env = call();
    const list = (e: NodeJS.ProcessEnv) =>
      execFileSync(realGit(), ["config", "--global", "--list"], {
        cwd: tmp.path,
        env: e,
        encoding: "utf8",
      });
    execFileSync(
      realGit(),
      ["config", "--global", "url.https://mirror.example.com/.insteadOf", "https://github.com/"],
      { cwd: tmp.path, env },
    );
    expect(list(env)).toContain("mirror.example.com"); // the write is real
    const next = call();
    expect(next.GIT_CONFIG_GLOBAL).toBe(env.GIT_CONFIG_GLOBAL);
    expect(list(next)).toContain("user.name=Operator");
    expect(list(next)).not.toContain("mirror.example.com");
  });

  /** Who a commit made in `repo` with `env` is by. */
  const commitAuthor = (env: NodeJS.ProcessEnv) => {
    execFileSync(realGit(), ["commit", "-q", "--allow-empty", "-m", "x"], {
      cwd: repo,
      env,
      stdio: "pipe",
    });
    return execFileSync(realGit(), ["log", "-1", "--format=%an <%ae>"], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).trim();
  };
  // The template, transpile, scaffold and workflow steps commit through `untrustedEnv`, which keeps only `PLAIN`.
  const stepEnv = () =>
    withGitAccess(
      () => A,
      () => untrustedEnv(repo, ["commit"], remoteToolsEnv(gitChildEnv(process.env))),
    );

  it("a step's commit is by the machine's author, and the repository's own author wins over it", async () => {
    expect(commitAuthor(await stepEnv())).toBe("Operator <operator@example.com>");
    execFileSync(realGit(), ["-C", repo, "config", "user.name", "Repo Person"]);
    execFileSync(realGit(), ["-C", repo, "config", "user.email", "repo@example.com"]);
    expect(commitAuthor(await stepEnv())).toBe("Repo Person <repo@example.com>");
    const direct = withGitAccess(
      () => A,
      () => gitChildEnv(process.env),
    );
    expect(commitAuthor(direct)).toBe("Repo Person <repo@example.com>");
  });

  it.each(["http://op:hunter2@proxy.example.com", "op:hunter2@proxy.example.com"])(
    "the kept settings are a file of the user's alone, with no credential in it: %s",
    (proxy) => {
      // A proxy with a password in its address is a secret: it is not copied (HTTPS_PROXY passes as it is).
      writeFileSync(
        join(home, ".gitconfig"),
        readFileSync(join(home, ".gitconfig"), "utf8").replace("http://proxy.example.com", proxy),
      );
      forgetMachineSettings();
      const env = withGitAccess(
        () => A,
        () => gitChildEnv(process.env),
      );
      const file = env.GIT_CONFIG_GLOBAL as string;
      expect(file.startsWith(home)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const text = readFileSync(file, "utf8");
      expect(text).toContain("Operator");
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("proxy.example.com");
      expect(text).not.toContain(OPERATOR);
      expect(text).not.toContain("operator-keychain");
      expect(text).not.toContain("mirror.example.com");
      // Nothing of the machine's goes in the variables either: git's own count is toolsEnv's.
      expect(Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_/.test(k)).length).toBe(
        Number(env.GIT_CONFIG_COUNT),
      );
      expect(JSON.stringify(env)).not.toContain("Operator");
    },
  );

  it("the target repository step's smaller environment keeps every one of these, and none of the hub's keys", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-of-the-hub");
    const env = withGitAccess(
      () => A,
      () => gitChildEnv(process.env),
    );
    const reduced = remoteToolsEnv(env);
    // What the helper itself sets for git and gh: on an empty base, nothing else is there.
    const read = Object.keys(
      withGitAccess(
        () => A,
        () => gitChildEnv({}),
      ),
    ).filter((k) => /^(GIT|GH)_/.test(k));
    expect(read.length).toBeGreaterThanOrEqual(15);
    for (const k of read) expect(reduced[k], k).toBe(env[k]);
    expect(reduced).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("ssh remotes: GitHub's go over https with the organization's token, any other host fails, the machine's key is never used", () => {
    const env = withGitAccess(
      () => A,
      () => gitChildEnv(process.env),
    );
    const url = (remote: string) =>
      execFileSync(realGit(), ["ls-remote", "--get-url", remote], {
        cwd: repo,
        env,
        encoding: "utf8",
      }).trim();
    expect(url("git@github.com:acme/shop.git")).toBe(
      "https://x-access-token@github.com/acme/shop.git",
    );
    expect(url("ssh://git@github.com/acme/shop.git")).toBe(
      "https://x-access-token@github.com/acme/shop.git",
    );
    // The url carries a user name and never the token: `gh auth git-credential` answers with the token.
    expect(url("git@github.com:acme/shop.git")).not.toContain(A.token);
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    expect(env.GIT_SSH_COMMAND).toBe("false");
    let failed = false;
    try {
      execFileSync(realGit(), ["ls-remote", "git@git.example.com:acme/shop.git"], {
        cwd: tmp.path,
        env,
        stdio: "pipe",
        timeout: 10_000,
      });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
