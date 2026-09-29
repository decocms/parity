import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveSettings } from "../../src/server/cockpit-settings.js";
import {
  autoMergePrs,
  autoOpenPrs,
  baselineWaiver,
  failingSpecsFromLog,
  foldChecks,
  openPr,
  prPlan,
  readTask,
} from "../../src/server/cockpit-tasks.js";
import { makeTmpDir } from "../helpers/tmp-dir.js";

// The one outward step: push + PR. Exercised against a real bare "origin"
// with main and develop (git-flow), and a stand-in `gh` that records its call.
describe("cockpit tasks — Push & open PR", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const env0 = { ...process.env };
  afterEach(() => {
    process.env = { ...env0 };
    tmp.cleanup();
  });
  const sh = (cwd: string, ...a: string[]) =>
    execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

  function setup() {
    tmp = makeTmpDir();
    process.env.PARITY_HOME = join(tmp.path, "home");
    const origin = join(tmp.path, "origin.git");
    const repo = join(tmp.path, "repo");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, repo], { stdio: "ignore" });
    sh(repo, "config", "user.email", "t@t");
    sh(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "a\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-qm", "base");
    sh(repo, "push", "-q", "origin", "main");
    sh(repo, "checkout", "-qb", "develop");
    writeFileSync(join(repo, "dev.txt"), "develop only\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-qm", "develop work");
    sh(repo, "push", "-q", "origin", "develop");
    sh(repo, "checkout", "-q", "main");
    // the task: a worktree cut from main, with one commit of its own
    const planDir = join(repo, ".parity");
    const dir = join(planDir, "tasks", "task-pr");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(planDir, "migration.json"), JSON.stringify({ target: { dir: repo } }));
    const cut = sh(repo, "rev-parse", "origin/main");
    const wt = join(dir, "wt");
    sh(repo, "worktree", "add", "-q", "-b", "cockpit/task-pr", wt, cut);
    writeFileSync(join(wt, "fix.txt"), "fix\n");
    sh(wt, "add", ".");
    sh(wt, "commit", "-qm", "fix(css): cards fit 8 per row");
    writeFileSync(
      join(dir, "task.json"),
      JSON.stringify({
        id: "task-pr",
        text: "cards menores",
        page: "/",
        device: "desktop",
        side: "cand",
        worktree: wt,
        branch: "cockpit/task-pr",
        base: { ref: "origin/main", sha: cut },
        shots: { prod: null, cand: null },
      }),
    );
    writeFileSync(
      join(dir, "stream.jsonl"),
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: 'PARITY_RESULT: {"ok":true,"branch":"cockpit/task-pr","qa":"pass","summary":"cards fit"}' })}\n`,
    );
    writeFileSync(join(dir, "exit"), "0\n");
    // stand-in gh: records its argv, prints a PR URL
    const bin = join(tmp.path, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      // \`pr view\` answers with the scripted rollup (none → "no PR yet");
      // merges are logged; anything else is \`pr create\`.
      `#!/bin/sh
echo "$@" >> "${join(tmp.path, "gh-log")}"
case "$1 $2" in
  "pr view") cat "${join(tmp.path, "rollup.json")}" 2>/dev/null || exit 1 ;;
  "pr merge") echo merged ;;
  *) echo "$@" > "${join(tmp.path, "gh-args")}"; echo https://github.com/acme/shop/pull/42 ;;
esac
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH}`;
    saveSettings(planDir, { prBase: "develop" });
    return { origin, planDir, dir };
  }

  it("rebases the task's commits onto the base, pushes, and records the PR", () => {
    const { origin, planDir, dir } = setup();
    const plan = prPlan(planDir, "task-pr");
    expect(plan.base).toBe("develop");
    expect(plan.rebase).toBe(true);
    expect(plan.commits).toHaveLength(1);

    const r = openPr(planDir, "task-pr");
    expect(r.url).toBe("https://github.com/acme/shop/pull/42");
    // pushed, and on top of develop — the PR carries the fix and nothing else
    const log = execFileSync(
      "git",
      ["--git-dir", origin, "log", "--format=%s", "cockpit/task-pr"],
      {
        encoding: "utf8",
      },
    )
      .trim()
      .split("\n");
    expect(log[0]).toBe("fix(css): cards fit 8 per row");
    expect(log).toContain("develop work");
    expect(readFileSync(join(tmp.path, "gh-args"), "utf8")).toMatch(
      /--base develop --head cockpit\/task-pr/,
    );
    expect(JSON.parse(readFileSync(join(dir, "pr.json"), "utf8")).url).toBe(r.url);
  });

  const rollup = (checks: object[]) =>
    writeFileSync(
      join(tmp.path, "rollup.json"),
      JSON.stringify({
        url: "https://github.com/acme/shop/pull/42",
        number: 42,
        state: "OPEN",
        mergeable: "MERGEABLE",
        statusCheckRollup: checks,
      }),
    );
  const merges = () =>
    (existsSync(join(tmp.path, "gh-log")) ? readFileSync(join(tmp.path, "gh-log"), "utf8") : "")
      .split("\n")
      .filter((l) => l.startsWith("pr merge"));

  it("merges once every check passed — with the repo's method — and not before", () => {
    const { planDir, dir } = setup();
    saveSettings(planDir, {
      prBase: "develop",
      mergeMethod: "merge",
      githubUser: "x",
      cutFrom: "origin/develop",
    });
    openPr(planDir, "task-pr");
    rollup([
      { name: "Build", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Cypress", status: "IN_PROGRESS", conclusion: "" },
    ]);
    autoMergePrs(planDir);
    expect(merges()).toHaveLength(0); // Cypress still running
    rollup([
      { name: "Build", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Cypress", status: "COMPLETED", conclusion: "SUCCESS" },
    ]);
    autoMergePrs(planDir);
    expect(merges()).toEqual(["pr merge 42 --merge"]);
    expect(JSON.parse(readFileSync(join(dir, "pr-merge.json"), "utf8")).ok).toBe(true);
    autoMergePrs(planDir);
    expect(merges()).toHaveLength(1); // recorded, never merged twice
  });

  it("never merges with zero checks", () => {
    const { planDir } = setup();
    saveSettings(planDir, {
      prBase: "develop",
      mergeMethod: "merge",
      githubUser: "x",
      cutFrom: "origin/develop",
    });
    openPr(planDir, "task-pr");
    rollup([]);
    autoMergePrs(planDir);
    expect(merges()).toHaveLength(0);
  });

  it("a red check sends the task back to its orchestrator, once", () => {
    const { planDir, dir } = setup();
    saveSettings(planDir, {
      prBase: "develop",
      mergeMethod: "merge",
      githubUser: "x",
      cutFrom: "origin/develop",
    });
    openPr(planDir, "task-pr");
    rollup([{ name: "Gates", status: "COMPLETED", conclusion: "FAILURE" }]);
    process.env.PARITY_CLAUDE_BIN = "true";
    autoMergePrs(planDir);
    expect(merges()).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(dir, "ci-retry.json"), "utf8")).failing).toEqual(["Gates"]);
    expect(readFileSync(join(dir, "prompt-2.md"), "utf8")).toMatch(/CI failed on PR #42: Gates/);
  });

  it("refuses a task that is not done", () => {
    const { planDir, dir } = setup();
    writeFileSync(join(dir, "exit"), "1\n");
    expect(() => openPr(planDir, "task-pr")).toThrow(/only a done task/);
  });

  it("a done task gets its PR without anyone clicking, once", () => {
    const { planDir, dir } = setup();
    autoOpenPrs(planDir);
    expect(JSON.parse(readFileSync(join(dir, "pr-auto.json"), "utf8")).ok).toBe(true);
    expect(readTask(planDir, "task-pr")?.delivery?.prUrl).toBe(
      "https://github.com/acme/shop/pull/42",
    );
    // a second sweep does not open another
    rmSync(join(tmp.path, "gh-args"));
    autoOpenPrs(planDir);
    expect(existsSync(join(tmp.path, "gh-args"))).toBe(false);
  });
});

describe("cockpit tasks — wait for every check, then merge", () => {
  it("folds check runs and commit statuses; skipped counts as passed", () => {
    const c = foldChecks([
      { name: "Build", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "React Doctor", status: "COMPLETED", conclusion: "SKIPPED" },
      { name: "Cypress", status: "IN_PROGRESS", conclusion: "" },
      { context: "vercel", state: "FAILURE" },
    ]);
    expect(c).toMatchObject({
      total: 4,
      passed: 2,
      pending: 1,
      failed: 1,
      failing: ["vercel"],
      waiting: ["Cypress"],
    });
  });

  it("zero checks is not green", () => {
    expect(foldChecks([])).toMatchObject({ total: 0, passed: 0, failed: 0, pending: 0 });
  });
});

describe("cockpit tasks — a red check the base branch already has", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const env0 = { ...process.env };
  afterEach(() => {
    process.env = { ...env0 };
    tmp?.cleanup();
  });

  const cypressLog = (specs: string[]) =>
    specs
      .map((s) => `  ^[[90m│^[[39m ^[[31m✖^[[39m  ^[[0m${s}^[[0m   ^[[90m01:37^[[39m`)
      .join("\n");

  it("reads failing specs from a run log, colour codes and all", () => {
    expect(failingSpecsFromLog(cypressLog(["b.test.js", "a.test.js"]))).toEqual([
      "a.test.js",
      "b.test.js",
    ]);
    expect(failingSpecsFromLog("Error: something broke")).toBeNull();
  });

  // a gh that answers: merged PRs into develop, each PR's checks, each run's log
  function fakeGh(cfg: { baseRed: number; ours: string[]; theirs: string[] | null }) {
    tmp = makeTmpDir();
    const bin = join(tmp.path, "bin");
    mkdirSync(bin);
    const merged = JSON.stringify(
      [1, 2, 3, 4, 5].map((n) => ({ number: n, headRefName: `feature/${n}` })),
    );
    const checks = (red: boolean, run: number) =>
      JSON.stringify([
        {
          name: "Cypress",
          state: red ? "FAILURE" : "SUCCESS",
          link: `https://x/actions/runs/${run}/job/1`,
        },
      ]);
    writeFileSync(join(tmp.path, "merged.json"), merged);
    for (let n = 1; n <= 5; n++)
      writeFileSync(join(tmp.path, `checks-${n}.json`), checks(n <= cfg.baseRed, 100 + n));
    writeFileSync(join(tmp.path, "checks-42.json"), checks(true, 142));
    writeFileSync(join(tmp.path, "log-142"), cypressLog(cfg.ours));
    writeFileSync(join(tmp.path, "log-101"), cfg.theirs ? cypressLog(cfg.theirs) : "no summary");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "pr list") cat "${tmp.path}/merged.json" ;;
  "pr checks") cat "${tmp.path}/checks-$3.json" ;;
  "run view") cat "${tmp.path}/log-$3" ;;
esac
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  }

  it("waives a check broken on the base with the same failing specs", () => {
    const env = fakeGh({
      baseRed: 5,
      ours: ["datalayer.test.js"],
      theirs: ["datalayer.test.js", "home.test.js"],
    });
    const w = baselineWaiver("acme/shop", 42, "develop", "Cypress", env);
    expect(w.waived).toBe(true);
    expect(w.why).toMatch(/5\/5 recent PRs into develop/);
  });

  it("blocks a new failing spec, a check that is fine on the base, and an unreadable log", () => {
    expect(
      baselineWaiver(
        "acme/shop",
        42,
        "develop",
        "Cypress",
        fakeGh({ baseRed: 5, ours: ["new.test.js"], theirs: ["old.test.js"] }),
      ).why,
    ).toMatch(/new failures not on develop: new.test.js/);
    tmp.cleanup();
    expect(
      baselineWaiver(
        "acme/shop",
        42,
        "develop",
        "Cypress",
        fakeGh({ baseRed: 1, ours: ["a.test.js"], theirs: ["a.test.js"] }),
      ).waived,
    ).toBe(false);
    tmp.cleanup();
    expect(
      baselineWaiver(
        "acme/shop",
        42,
        "develop",
        "Cypress",
        fakeGh({ baseRed: 5, ours: ["a.test.js"], theirs: null }),
      ).why,
    ).toMatch(/could not read/);
  });
});
