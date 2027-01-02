import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeIn } from "../../src/hub/branch-tree.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { BOOTSTRAP_BRANCH, runTemplateBootstrap } from "../../src/hub/template-bootstrap.ts";
import { runProcess } from "../../src/hub/worker.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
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
function deps(over: { template?: string; prs?: string; create?: number } = {}) {
  const gh: string[] = [];
  const envs: Array<{ tool: string; env: NodeJS.ProcessEnv }> = [];
  const run: Run = async (argv, o) => {
    envs.push({ tool: argv[0] as string, env: o.env });
    if (argv[0] !== "gh") return runProcess(argv, o);
    gh.push(argv.join(" "));
    if (argv[1] === "api")
      return { exit: over.template ? 1 : 0, out: "abc\n", err: over.template ?? "" };
    if (argv[2] === "list") return { exit: 0, out: over.prs ?? "[]", err: "" };
    if (over.create) return { exit: over.create, out: "", err: "HTTP 502" };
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
    expect(f.gh).toEqual(["gh api repos/deco-sites/storefront-tanstack/commits/HEAD --jq .sha"]);
    // `gh` with the caller's credential; git in the checkout and its worktree with none: the remote here is a
    // path, which `remoteEnv` gives no token (`branch-tree.ts`).
    expect(f.envs.filter((e) => e.tool === "gh").length).toBeGreaterThan(0);
    expect(f.envs.filter((e) => e.tool === "git").length).toBeGreaterThan(0);
    for (const e of f.envs)
      if (e.tool === "gh") expect(e.env).toBe(ENV);
      else expect(e.env).not.toHaveProperty("GH_TOKEN");
    expect(
      readEvents(dir)
        .filter((e) => e.type === "template-end")
        .at(-1)?.status,
    ).toBe("bootstrapped");
  });

  it("keeps the FastStore template's theme entry, with the starter's brand tokens after it", async () => {
    setState({ platform: "faststore-v4" });
    writeFileSync(
      join(dir, "migrate", "shop.example.com", "custom-theme.scss"),
      ".theme {\n  --fs-color-primary-bkg: #c00;\n}\n",
    );
    const f = deps();
    // The template's entry: what it loads is most of the theme.
    f.clone.mockImplementation(async (_template: string, into: string) => {
      mkdirSync(join(into, "src", "themes"), { recursive: true });
      writeFileSync(join(into, "yarn.lock"), "\n");
      writeFileSync(
        join(into, "src", "themes", "custom-theme.scss"),
        '@use "base";\n@use "brand/components";\n.theme {\n  @include components.apply();\n}\n',
      );
      return null;
    });
    expect(await runTemplateBootstrap({ dir }, f.deps)).toMatchObject({
      status: "bootstrapped",
      template: "deco-sites/storefront-faststore",
      theme: "src/themes/custom-theme.scss",
    });
    const entry = git(remote, "show", `${BRANCH}:src/themes/custom-theme.scss`);
    expect(entry).toContain('@use "base";');
    expect(entry).toContain("@include components.apply();");
    expect(entry.indexOf("--fs-color-primary-bkg: #c00")).toBeGreaterThan(entry.indexOf("@use"));
    expect(state().conventions).toEqual({ packageManager: "yarn" });
  });

  it("parity's own settings and git's files are not code; anything else is", () => {
    const empty = ["README.md", ".gitignore", ".parity", ".parityignore", ".parityrc.json"];
    expect(codeIn(empty.join("\n"))).toEqual([]);
    expect(codeIn([...empty, "package.json", ".parityrc.ts"].join("\n"))).toEqual([
      "package.json",
      ".parityrc.ts",
    ]);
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
    expect(f.gh.at(-1)).toContain("--base main");
    const q = readQuestions(dir);
    expect(q).toMatchObject([{ status: "open", phase: "template-bootstrap" }]);
    // Asked again while the question is open: the same question, no second copy.
    const again = await runTemplateBootstrap({ dir }, f.deps);
    expect(again).toMatchObject({ status: "waiting", questionId: q[0]?.id });
    expect(f.clone).toHaveBeenCalledTimes(1);
  });

  describe("a repository that is the migration's own, its default branch in the contract (#1078)", () => {
    const own = (merge: object = {}) =>
      setState(
        { branch: "main" },
        {
          autonomy: {
            ...{ mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
            contract: {
              merge: { by: "hub", repo: "acme/store", base: "main", migrationOnly: true, ...merge },
            },
          },
        },
      );

    it("publishes what the hub wrote straight to it, with a plain push, and no PR", async () => {
      own();
      const main = git(remote, "rev-parse", "main");
      const f = deps();
      const out = await runTemplateBootstrap({ dir }, f.deps);
      expect(out.status).toBe("bootstrapped");
      expect(git(remote, "rev-parse", "main~1")).toBe(main);
      expect(files("main")).toContain("package.json");
      expect(f.gh.filter((c) => c.startsWith("gh pr"))).toEqual([]);
      expect(readQuestions(dir)).toEqual([]);
      const e = readEvents(dir).filter((x) => x.type === "hub-pushed");
      expect(e).toMatchObject([{ branch: "main", sha: git(remote, "rev-parse", "main") }]);
    });

    it("a push the branch refuses (protection, or someone moved it): a PR and a person, saying so", async () => {
      own();
      // As GitHub answers a push its branch protection refuses.
      const f = deps();
      const run: Run = async (argv, o) => {
        if (
          argv[0] === "git" &&
          argv.includes("push") &&
          argv.some((a) => a === "HEAD:refs/heads/main")
        )
          return { exit: 1, out: "", err: "remote: error: GH006: Protected branch update failed" };
        return f.deps.run(argv, o);
      };
      const main = git(remote, "rev-parse", "main");
      const out = await runTemplateBootstrap({ dir }, { ...f.deps, run });
      expect(out.status).toBe("waiting");
      expect(git(remote, "rev-parse", "main")).toBe(main);
      expect(f.gh.filter((c) => c.startsWith("gh pr create"))).toHaveLength(1);
      expect(readQuestions(dir)[0]?.question).toMatch(
        /push to main was refused: .*Protected branch/,
      );
    });

    it("an existing repository's default branch: a PR and a person, as before", async () => {
      own({ migrationOnly: false });
      const main = git(remote, "rev-parse", "main");
      const f = deps();
      expect((await runTemplateBootstrap({ dir }, f.deps)).status).toBe("waiting");
      expect(git(remote, "rev-parse", "main")).toBe(main);
      expect(f.gh.filter((c) => c.startsWith("gh pr create"))).toHaveLength(1);
    });
  });

  it.each([
    ["nothing there", "gh: Not Found (HTTP 404)", "read access to the contents of"],
    [
      "a token that may not",
      "gh: Resource not accessible (HTTP 403)",
      "read access to the contents of",
    ],
    ["a rate limit", "gh: API rate limit exceeded (HTTP 403)", "cannot be told"],
    ["no network", "error connecting to api.github.com", "cannot be told"],
  ])("says which access to grant when the template is not readable (%s)", async (_, err, why) => {
    const f = deps({ template: err });
    const out = await runTemplateBootstrap({ dir }, f.deps);
    expect(out).toMatchObject({ status: "failed", reason: expect.stringContaining(why) });
    expect(out.status === "failed" && out.reason).toContain("deco-sites/storefront-tanstack");
    expect(f.clone).not.toHaveBeenCalled();
  });

  describe("a second attempt when the migration lands on the default branch", () => {
    const tip = () => git(remote, "rev-parse", BOOTSTRAP_BRANCH);
    /** A first attempt that pushed its copy and died before its PR; main moved since. */
    beforeEach(async () => {
      setState({ branch: "main" });
      expect((await runTemplateBootstrap({ dir }, deps({ create: 1 }).deps)).status).toBe("failed");
      expect(readQuestions(dir)).toEqual([]);
      writeFileSync(join(work, "LICENSE"), "x\n");
      git(work, "add", "LICENSE");
      git(work, "commit", "-qm", "licence");
      git(work, "push", "-q", "origin", "HEAD:main");
    });

    it("replaces the step's own branch when no PR is open from it, and touches no other", async () => {
      const [left, main, other] = [
        tip(),
        git(remote, "rev-parse", "main"),
        git(remote, "rev-parse", BRANCH),
      ];
      // A fork's branch of the same name is not the step's.
      const prs = JSON.stringify([
        { url: "https://github.com/acme/store/pull/9", isCrossRepository: true },
      ]);
      const f = deps({ prs });
      expect((await runTemplateBootstrap({ dir }, f.deps)).status).toBe("waiting");
      expect(tip()).not.toBe(left);
      expect(git(remote, "rev-parse", `${BOOTSTRAP_BRANCH}~1`)).toBe(main);
      expect(git(remote, "rev-parse", "main")).toBe(main);
      expect(git(remote, "rev-parse", BRANCH)).toBe(other);
      expect(f.gh.filter((c) => c.startsWith("gh pr create")).length).toBe(1);
      expect(readQuestions(dir)[0]?.question).toContain("/pull/1 ");
    });

    it("waits on the PR open from it, and pushes nothing", async () => {
      const left = tip();
      const url = "https://github.com/acme/store/pull/7";
      const f = deps({ prs: JSON.stringify([{ url, isCrossRepository: false }]) });
      expect((await runTemplateBootstrap({ dir }, f.deps)).status).toBe("waiting");
      expect(readQuestions(dir)[0]?.question).toContain(url);
      expect(tip()).toBe(left);
      expect(f.gh.some((c) => c.startsWith("gh pr create"))).toBe(false);
      // Answered without a merge: asked again, never a failure.
      answerQuestion(dir, String(readQuestions(dir)[0]?.id), "done");
      expect((await runTemplateBootstrap({ dir }, f.deps)).status).toBe("waiting");
      expect(readQuestions(dir)[1]).toMatchObject({ status: "open" });
    });

    it("replaces nothing when the open PRs cannot be read, or the branch moved after it was", async () => {
      const left = tip();
      expect(await runTemplateBootstrap({ dir }, deps({ prs: "" }).deps)).toMatchObject({
        ...{ status: "failed", reason: expect.stringContaining("cannot be read") },
      });
      expect(tip()).toBe(left);
      const f = deps();
      const run: Run = async (argv, o) => {
        const r = await f.deps.run(argv, o);
        // Somebody pushes to it right after the step read it.
        if (argv[2] === "list") git(remote, "update-ref", `refs/heads/${BOOTSTRAP_BRANCH}`, "main");
        return r;
      };
      expect(await runTemplateBootstrap({ dir }, { ...f.deps, run })).toMatchObject({
        ...{ status: "failed", reason: expect.stringContaining("git push") },
      });
      expect(tip()).toBe(git(remote, "rev-parse", "main"));
    });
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
    // To a target it does not write, the template is copied as for any other source: here its capture is missing.
    setState(
      { platform: "faststore-v4" },
      { source: { prodUrl: "https://shop.example.com", kind: "deco-fresh" } },
    );
    expect(await runTemplateBootstrap({ dir }, f.deps)).toMatchObject({
      ...{ status: "failed", reason: expect.stringContaining("no starter theme") },
    });
  });
});

describe("the store's VTEX account (faststore-deco-file)", () => {
  /** A config shaped as the decofile template's: its account a placeholder behind the env variable. */
  const CONFIG =
    "module.exports = {\n  api: {\n    storeId: process.env.VTEX_STORE_ID || 'your-vtex-account',\n  },\n}\n";
  const withConfig = (f: ReturnType<typeof deps>, text: string | null) => {
    const inner = f.clone.getMockImplementation();
    f.clone.mockImplementation(async (t: string, into: string) => {
      const r = await inner?.(t, into);
      if (text !== null) writeFileSync(join(into, "discovery.config.js"), text);
      return r ?? null;
    });
    return f;
  };
  const decofile = { platform: "faststore-deco-file" };
  const live = (source: Record<string, unknown>) =>
    setState(decofile, { source: { prodUrl: "https://shop.example.com", ...source } });

  it("sets the account the detection found as the public storeId, and says where it came from", async () => {
    live({ kind: "live-only", vtexAccount: "acme" });
    const f = withConfig(deps(), CONFIG);
    const out = await runTemplateBootstrap({ dir }, f.deps);
    expect(out).toMatchObject({
      status: "bootstrapped",
      account: "account acme (from state) in discovery.config.js",
    });
    expect(git(remote, "show", `${BRANCH}:discovery.config.js`)).toContain(
      "storeId: process.env.VTEX_STORE_ID || 'acme',",
    );
  });

  it("reads it from the hosts of the capture when nothing recorded it", async () => {
    live({ kind: "live-only" });
    writeFileSync(
      join(dir, "migrate", "shop.example.com", "blocks.json"),
      JSON.stringify([
        {
          treePath: "store.home/image#1",
          props: { src: "https://acme.vtexassets.com/arquivos/ids/1/a.jpg" },
        },
      ]),
    );
    const out = await runTemplateBootstrap({ dir }, withConfig(deps(), CONFIG).deps);
    expect(out).toMatchObject({ account: "account acme (from capture) in discovery.config.js" });
  });

  it("false positive: with no account seen, the placeholder stays and the outcome says so", async () => {
    live({ kind: "live-only" });
    const out = await runTemplateBootstrap({ dir }, withConfig(deps(), CONFIG).deps);
    expect(out).toMatchObject({ status: "bootstrapped" });
    expect(out.status === "bootstrapped" && out.account).toContain("no VTEX account was detected");
    expect(git(remote, "show", `${BRANCH}:discovery.config.js`)).toContain("'your-vtex-account'");
  });

  it("a config of another shape is said, never passed off as set", async () => {
    live({ kind: "live-only", vtexAccount: "acme" });
    const out = await runTemplateBootstrap(
      { dir },
      withConfig(deps(), "module.exports = {}\n").deps,
    );
    expect(out.status === "bootstrapped" && out.account).toContain("account acme not set");
  });
});
