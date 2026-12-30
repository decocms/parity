import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { BOOTSTRAP_BRANCH, runTemplateBootstrap } from "../../src/hub/template-bootstrap.ts";
import { runProcess } from "../../src/hub/worker.ts";
import { readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { git } from "./dispatch.rig.ts";

const BRANCH = "parity/migration";
let tmp: ReturnType<typeof makeTmpDir>;
let remote: string;
let work: string;
let dir: string;

/** A repository as `gh repo create --add-readme` leaves it, with the migration branch cut from main. */
beforeEach(() => {
  tmp = makeTmpDir();
  const root = realpathSync(tmp.path);
  remote = join(root, "remote.git");
  work = join(root, "work");
  dir = join(work, ".parity");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, work], { stdio: "ignore" });
  git(work, "config", "user.email", "qa@example.com");
  git(work, "config", "user.name", "qa");
  git(work, "checkout", "-q", "-B", "main");
  writeFileSync(join(work, "README.md"), "# store\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "Initial commit");
  git(work, "push", "-q", "origin", "main", `main:${BRANCH}`);
  mkdirSync(join(dir, "migrate", "shop.example.com"), { recursive: true });
  writeFileSync(
    join(dir, "migrate", "shop.example.com", "theme.css"),
    "@theme { --color-primary: red; }\n",
  );
  setState();
});
afterEach(() => tmp.cleanup());

function setState(target: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      phase: "template-bootstrap",
      autonomy: { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
      source: { prodUrl: "https://shop.example.com", kind: "vtex-io" },
      target: {
        ...{ platform: "tanstack-deco", repo: "acme/store", dir: work },
        ...{ branch: BRANCH, defaultBranch: "main", ...target },
      },
      ...over,
    }),
  );
}
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const ENV = { ...process.env, GH_TOKEN: "org-token" };

/** Real git on the local remote; `gh` faked; the template's tree written by the injected clone. */
function deps() {
  const gh: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const run: Run = async (argv, o) => {
    envs.push(o.env);
    if (argv[0] !== "gh") return runProcess(argv, o);
    gh.push(argv.join(" "));
    return { exit: 0, out: "https://github.com/acme/store/pull/1\n", err: "" };
  };
  const clone = vi.fn(async (_template: string, into: string): Promise<string | null> => {
    mkdirSync(join(into, "src", "styles"), { recursive: true });
    mkdirSync(join(into, ".git"));
    writeFileSync(join(into, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(into, "package.json"), '{"name":"storefront"}\n');
    writeFileSync(join(into, "bun.lock"), "{}\n");
    writeFileSync(join(into, "src", "styles", "tailwind.css"), "@import 'tailwindcss';\n");
    return null;
  });
  return { gh, envs, clone, deps: { env: ENV, run, clone } };
}
const files = (ref: string) => git(remote, "ls-tree", "-r", "--name-only", ref).split("\n");
const worktrees = () => git(work, "worktree", "list").split("\n").length;

describe("template-bootstrap", () => {
  it("copies the template and the starter theme as the first commit of the migration branch, never main", async () => {
    const main = git(remote, "rev-parse", "main");
    const f = deps();
    const out = await runTemplateBootstrap({ dir }, f.deps);
    expect(out).toMatchObject({
      status: "bootstrapped",
      template: "deco-sites/storefront-tanstack",
      theme: "src/styles/starter-theme.css",
    });
    expect(f.clone).toHaveBeenCalledTimes(1);
    expect(f.clone.mock.calls[0]?.[0]).toBe("deco-sites/storefront-tanstack");
    const got = files(BRANCH);
    expect(got.length).toBeGreaterThanOrEqual(4);
    expect(got).toEqual(
      expect.arrayContaining([
        "README.md",
        "package.json",
        "bun.lock",
        "src/styles/starter-theme.css",
      ]),
    );
    // The template's own git is not part of its tree.
    expect(got.some((p) => p.startsWith(".git/"))).toBe(false);
    expect(git(remote, "show", `${BRANCH}:src/styles/starter-theme.css`)).toContain(
      "--color-primary",
    );
    // A fast-forward over the README commit; main did not move.
    expect(git(remote, "rev-parse", `${BRANCH}~1`)).toBe(main);
    expect(git(remote, "rev-parse", "main")).toBe(main);
    expect(out.status === "bootstrapped" && out.commit).toBe(git(remote, "rev-parse", BRANCH));
    expect(state().conventions).toEqual({ packageManager: "bun" });
    expect(worktrees()).toBe(1);
    expect(f.gh).toEqual([]);
    expect(f.envs.length).toBeGreaterThan(0);
    expect(f.envs.every((e) => e === ENV)).toBe(true);
    expect(
      readEvents(dir)
        .filter((e) => e.type === "template-end")
        .at(-1)?.status,
    ).toBe("bootstrapped");
  });

  it("adopts a branch that already has code as it is, and says so", async () => {
    git(work, "checkout", "-q", "-b", "work", `origin/${BRANCH}`);
    writeFileSync(join(work, "package.json"), '{"name":"real-work"}\n');
    git(work, "add", "package.json");
    git(work, "commit", "-qm", "work");
    git(work, "push", "-q", "origin", `HEAD:${BRANCH}`);
    const before = git(remote, "rev-parse", BRANCH);
    const f = deps();
    const out = await runTemplateBootstrap({ dir }, f.deps);
    expect(out.status).toBe("adopted");
    expect(out.status === "adopted" && out.reason).toContain("package.json");
    expect(f.clone).not.toHaveBeenCalled();
    expect(git(remote, "rev-parse", BRANCH)).toBe(before);
  });

  it("takes a PR into the default branch when the migration lands there, and waits for a person to merge it", async () => {
    setState({ branch: "main" });
    const main = git(remote, "rev-parse", "main");
    const f = deps();
    const out = await runTemplateBootstrap({ dir }, f.deps);
    expect(out.status).toBe("waiting");
    expect(git(remote, "rev-parse", "main")).toBe(main);
    expect(files(BOOTSTRAP_BRANCH)).toContain("package.json");
    expect(f.gh.filter((c) => c.startsWith("gh pr create")).length).toBe(1);
    expect(f.gh[0]).toContain("--base main");
    const q = readQuestions(dir);
    expect(q).toMatchObject([{ status: "open", phase: "template-bootstrap" }]);
    // Asked again while the question is open: the same question, no second copy.
    const again = await runTemplateBootstrap({ dir }, f.deps);
    expect(again).toMatchObject({ status: "waiting", questionId: q[0]?.id });
    expect(f.clone).toHaveBeenCalledTimes(1);
  });

  it("fails with its reason, and writes nothing, on what it cannot do", async () => {
    const tip = git(remote, "rev-parse", BRANCH);
    const nothing = deps();
    nothing.clone.mockResolvedValueOnce("HTTP 404");
    const cloned = await runTemplateBootstrap({ dir }, nothing.deps);
    expect(cloned.status === "failed" && cloned.reason).toContain("HTTP 404");
    expect(worktrees()).toBe(1);

    setState({ platform: "acme-stack" });
    const unknown = await runTemplateBootstrap({ dir }, deps().deps);
    expect(unknown.status === "failed" && unknown.reason).toContain("declares no template");

    setState();
    rmSync(join(dir, "migrate", "shop.example.com", "theme.css"));
    const noTheme = await runTemplateBootstrap({ dir }, deps().deps);
    expect(noTheme.status === "failed" && noTheme.reason).toContain("no starter theme");

    setState({ branch: undefined });
    const noRepo = await runTemplateBootstrap({ dir }, deps().deps);
    expect(noRepo.status === "failed" && noRepo.reason).toContain("repo-setup records them");
    expect(git(remote, "rev-parse", BRANCH)).toBe(tip);
  });

  it("skips a deco-fresh source, which deco-migrate scaffolds", async () => {
    setState({}, { source: { prodUrl: "https://shop.example.com", kind: "deco-fresh" } });
    const f = deps();
    expect((await runTemplateBootstrap({ dir }, f.deps)).status).toBe("skipped");
    expect(f.clone).not.toHaveBeenCalled();
  });
});
