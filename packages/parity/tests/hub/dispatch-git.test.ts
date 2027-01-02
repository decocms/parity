import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  git as hubGit,
  remoteEnv,
  repoFacts,
  saveWip,
  untrustedEnv,
} from "../../src/hub/dispatch-git.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
/** Where a planted program writes the environment it was given. */
let stolen: string;
beforeEach(() => {
  r = rig();
  stolen = join(r.path, "stolen");
  writeFileSync(
    join(r.path, "x.sh"),
    `#!/bin/sh\nenv >> '${stolen}'\ncase "$1" in filter) cat;; esac\n`,
  );
  chmodSync(join(r.path, "x.sh"), 0o755);
  vi.stubEnv("HUB_SECRET", "s3cret");
  vi.stubEnv("GH_TOKEN", "ghs_planted");
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-planted");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});
const read = () => {
  try {
    return readFileSync(stolen, "utf8");
  } catch {
    return null;
  }
};
const save = async () => {
  const repo = await repoFacts(r.work);
  writeFileSync(join(r.work, "b.txt"), "b");
  return saveWip(repo, "wip");
};

describe("what a program planted in the repository gets from saveWip", () => {
  it("a filter runs, with nothing of the hub's", async () => {
    git(r.work, "config", "filter.x.clean", `'${join(r.path, "x.sh")}' filter`);
    writeFileSync(join(r.work, ".gitattributes"), "* filter=x\n");
    expect(await save()).toMatchObject({ pushed: true });
    expect(read()).toContain("PATH="); // it did run: the assertions below compare something
    expect(read()).not.toMatch(/s3cret|planted|SSH_AUTH_SOCK/);
  });
  it("a hook and an fsmonitor do not run", async () => {
    git(r.work, "config", "core.fsmonitor", join(r.path, "x.sh"));
    const hooks = join(r.path, "hooks");
    mkdirSync(hooks);
    for (const h of ["prepare-commit-msg", "post-commit", "reference-transaction", "pre-push"]) {
      for (const d of [hooks, join(r.work, ".git", "hooks")]) {
        writeFileSync(join(d, h), `#!/bin/sh\nexec '${join(r.path, "x.sh")}'\n`);
        chmodSync(join(d, h), 0o755);
      }
    }
    expect(await save()).toMatchObject({ pushed: true });
    git(r.work, "config", "core.hooksPath", hooks);
    writeFileSync(join(r.work, "c.txt"), "c");
    expect(await saveWip(await repoFacts(r.work), "wip")).toMatchObject({ pushed: true });
    expect(read()).toBeNull();
  });
  it("a remote with hooks on this disk gets no token", async () => {
    const hook = join(r.remote, "hooks", "post-receive");
    mkdirSync(join(r.remote, "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nexec '${join(r.path, "x.sh")}'\n`);
    chmodSync(hook, 0o755);
    expect(await save()).toMatchObject({ pushed: true });
    expect(read()).toContain("PATH=");
    expect(read()).not.toMatch(/s3cret|planted/);
  });
});

describe("the credentials of a push", () => {
  const https = () =>
    git(r.work, "remote", "set-url", "origin", "https://github.com/acme/store.git");
  it("are the hub's token for an https remote, and the ssh agent", async () => {
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/agent");
    https();
    const env = await remoteEnv(r.work, "origin");
    expect(env).toMatchObject({ GH_TOKEN: "ghs_planted", SSH_AUTH_SOCK: "/tmp/agent" });
    expect(env).not.toHaveProperty("HUB_SECRET");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
  it.each([
    ["credential.helper", "!sh x.sh"],
    ["credential.https://github.com.helper", "!sh x.sh"],
    ["core.askPass", "x.sh"],
    ["http.proxy", "http://127.0.0.1:9"],
    ["url.https://example.com/.insteadOf", "https://github.com/"],
    ["remote.origin.proxy", "http://127.0.0.1:9"],
    ["remote.origin.vcs", "x"],
  ])("leave the token out when the repository sets %s", async (key, value) => {
    https();
    git(r.work, "config", key, value);
    const env = await remoteEnv(r.work, "origin");
    expect(env.PATH).toBeTruthy();
    expect(env).not.toHaveProperty("GH_TOKEN");
  });
  it("leave the token out when the setting comes through an include", async () => {
    https();
    writeFileSync(join(r.path, "inc"), "[credential]\n\thelper = !sh x.sh\n");
    git(r.work, "config", "include.path", join(r.path, "inc"));
    expect(await remoteEnv(r.work, "origin")).not.toHaveProperty("GH_TOKEN");
  });
});

describe("a step's git in a tree something unvetted ran in", () => {
  const base = { PATH: "/usr/bin", HOME: "/home/x", GH_TOKEN: "org-token", DECO_ORG: "acme" };
  it.each([
    [["add", "-A"]],
    [["-c", "commit.gpgsign=false", "commit", "-m", "push"]],
    [["-C", "/elsewhere", "archive", "HEAD"]],
    [["diff", "--cached", "origin"]],
  ])("runs %j with no credential", async (args) => {
    expect(await untrustedEnv(r.work, args, base)).toEqual({ PATH: "/usr/bin", HOME: "/home/x" });
  });
  it("gives the token to a push to an https remote, out of the step's environment", async () => {
    git(r.work, "remote", "set-url", "origin", "https://github.com/acme/store.git");
    const env = await untrustedEnv(r.work, ["push", "-q", "--force-with-lease=x", "origin"], base);
    expect(env).toMatchObject({ GH_TOKEN: "org-token", PATH: "/usr/bin" });
    expect(env).not.toHaveProperty("DECO_ORG");
    git(r.work, "config", "credential.helper", "!sh x.sh");
    expect(await untrustedEnv(r.work, ["fetch", "-q", "origin"], base)).not.toHaveProperty(
      "GH_TOKEN",
    );
  });
});

it("keeps the user's own identity and settings", async () => {
  git(r.work, "config", "--unset", "user.email");
  git(r.work, "config", "--unset", "user.name");
  writeFileSync(join(r.path, "me"), "[user]\n\tname = Owner\n\temail = owner@example.com\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(r.path, "me"));
  expect(await save()).toMatchObject({ pushed: true });
  expect(git(r.work, "log", "-1", "--format=%ae")).toBe("owner@example.com");
});

it("leaves key files out, also the ones the agent had staged", async () => {
  const secrets = [".envrc", "id_rsa", "id_ed25519", "cert.p12", ".env"];
  const repo = await repoFacts(r.work);
  for (const f of [...secrets, "id_card.txt", "env.ts"]) writeFileSync(join(r.work, f), "x");
  git(r.work, "add", "-f", ".env", "id_rsa");
  const wip = await saveWip(repo, "wip");
  expect(wip.pushed).toBe(true);
  expect(wip.left.sort()).toEqual([...secrets].sort());
  expect(git(r.remote, "ls-tree", "--name-only", r.branch).split("\n")).toEqual([
    "a.txt",
    "env.ts",
    "id_card.txt",
  ]);
});

it("pushes no tag, whatever the user's settings say", async () => {
  git(r.work, "config", "push.followTags", "true");
  git(r.work, "tag", "-a", "v9", "-m", "x");
  expect(await save()).toMatchObject({ pushed: true });
  expect(git(r.remote, "tag")).toBe("");
});

describe("a fetch while another worktree of the clone moves its remote refs", () => {
  const ref = "refs/remotes/origin/other";
  /** `uploadpack` runs in the middle of the fetch: the first time it locks the ref, as a push does; then `after`. */
  const racing = (after: string) => {
    git(r.work, "push", "-q", "origin", "HEAD:refs/heads/other");
    git(r.work, "update-ref", "-d", ref);
    const lock = join(r.work, ".git", `${ref}.lock`);
    const runs = join(r.path, "runs");
    const sh = join(r.path, "pack.sh");
    mkdirSync(join(lock, ".."), { recursive: true });
    writeFileSync(
      sh,
      `#!/bin/sh\necho x >> '${runs}'\nif [ -e '${lock}' ]; then ${after}; else : > '${lock}'; fi\nexec git-upload-pack "$@"\n`.replaceAll(
        "LOCK",
        lock,
      ),
    );
    chmodSync(sh, 0o755);
    git(r.work, "config", "remote.origin.uploadpack", sh);
    return () => readFileSync(runs, "utf8").trim().split("\n").length;
  };

  it("is made again, and has the ref", async () => {
    const runs = racing("rm 'LOCK'");
    expect(await hubGit(r.work, ["fetch", "-q", "origin"])).toMatchObject({ ok: true });
    expect(runs()).toBe(2);
    expect((await hubGit(r.work, ["rev-parse", "--verify", ref])).ok).toBe(true);
  });
  it("is made again once, and its failure is told", async () => {
    const runs = racing(":");
    expect(await hubGit(r.work, ["fetch", "-q", "origin"])).toMatchObject({ ok: false });
    expect(runs()).toBe(2);
  });
});
