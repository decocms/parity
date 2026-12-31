import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { repoFacts } from "../../src/hub/dispatch-git.ts";
import { type Policy, judge } from "../../src/hub/dispatch-policy.ts";
import {
  MIGRATION_BRANCH,
  type Run,
  lastTargetRepo,
  repoSlug,
  runTargetRepo,
  targetPreflight,
} from "../../src/hub/target-repo.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { git, rig } from "./dispatch.rig.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
let checkout: string;
const CONFIRMED = { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" };
/** The hub's whole environment, as the step is handed it: git and gh get only what they read of it. */
const ENV = {
  GH_TOKEN: "org-token",
  PATH: "/usr/bin",
  GIT_TERMINAL_PROMPT: "0",
  HTTPS_PROXY: "http://proxy.example.com:3128",
  ANTHROPIC_API_KEY: "sk-ant-of-the-hub",
  PARITY_HUB_ADMIN_TOKEN: "admin-of-the-hub",
};
const { ANTHROPIC_API_KEY: _, PARITY_HUB_ADMIN_TOKEN: __, ...GIT_ENV } = ENV;

beforeEach(() => {
  tmp = makeTmpDir();
  checkout = join(tmp.path, "target");
  dir = join(checkout, ".parity");
  mkdirSync(dir, { recursive: true });
  setState();
});
afterEach(() => tmp.cleanup());

function setState(over: Record<string, unknown> = {}, target: Record<string, unknown> = {}) {
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({
      phase: "repo-setup",
      autonomy: CONFIRMED,
      target: { platform: "tanstack-deco", repo: "acme/store", dir: checkout, ...target },
      ...over,
    }),
  );
}
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));

type Reply = { exit?: number | null; out?: string; err?: string };
const DEFAULTS: Array<[string, Reply]> = [
  ["gh repo view acme/store --json nameWithOwner", { out: '{"nameWithOwner":"acme/store"}' }],
  ["gh repo view acme/store --json defaultBranchRef", { out: "main\n" }],
  ["git remote get-url origin", { out: "https://github.com/acme/store.git\n" }],
  ["git ls-remote", { out: "" }],
  ["gh api repos/acme/store/actions/permissions", { out: "false\n" }],
  ["git ls-tree", { out: "bun.lock\npackage.json\nsrc\n" }],
  ["gh api repos/acme/store/branches/main", { out: "false\n" }],
  ["gh api repos/acme/store/rules/branches/main", { out: "\n" }],
];
/** Every git and gh call, answered by the first prefix that matches; anything else succeeds silently. */
function fake(over: Array<[string, Reply]> = []) {
  const calls: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const run: Run = async (argv, o) => {
    // git runs as `git -c … -c … -C <checkout> <args>`: the test reads the args.
    const cmd = (argv[0] === "git" ? ["git", ...argv.slice(7)] : argv).join(" ");
    calls.push(cmd);
    envs.push(o.env);
    const hit = [...over, ...DEFAULTS].find(([k]) => cmd.startsWith(k))?.[1] ?? {};
    return { exit: 0, out: "", err: "", ...hit };
  };
  return { calls, envs, run, deps: { env: ENV, run } };
}

describe("the target repository as a step of the run", () => {
  it("adopts an existing repository: its own branch, Actions found off, the package manager, on the caller's credential", async () => {
    const f = fake();
    const out = await runTargetRepo({ dir }, f.deps);
    expect(out).toMatchObject({
      status: "ready",
      repo: "acme/store",
      branch: MIGRATION_BRANCH,
      defaultBranch: "main",
      created: false,
      asked: [],
    });
    expect(f.calls).toContain(
      `git push -q origin refs/remotes/origin/main:refs/heads/${MIGRATION_BRANCH}`,
    );
    expect(f.calls.some((c) => c.includes("PUT"))).toBe(false);
    // Before the first push: pushing the branch would run the repository's workflows.
    expect(f.calls.findIndex((c) => c.includes("actions/permissions"))).toBeLessThan(
      f.calls.findIndex((c) => c.startsWith("git push")),
    );
    expect(f.calls.some((c) => c.startsWith("gh repo create"))).toBe(false);
    expect(f.envs.length).toBe(f.calls.length);
    for (const e of f.envs) expect(e).toEqual(GIT_ENV);
    expect(state().target).toMatchObject({
      repo: "acme/store",
      branch: MIGRATION_BRANCH,
      defaultBranch: "main",
      actions: "disabled",
    });
    expect(state().conventions).toEqual({ packageManager: "bun" });
    expect(out.status === "ready" && out.missing).toContain(
      "the template copy and the starter theme",
    );
    expect(lastTargetRepo(readEvents(dir))?.status).toBe("ready");
  });

  const ON: Array<[string, Reply]> = [
    ["gh api -X PUT", {}],
    ["gh api repos/acme/store/actions/permissions", { out: "true\n" }],
  ];
  it("Actions of a repository that already existed: the owner says it first, and nothing is pushed before", async () => {
    const f = fake(ON);
    expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({ status: "waiting" });
    expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({ status: "waiting" });
    const [q, ...more] = readQuestions(dir);
    expect(more).toEqual([]);
    expect(q).toMatchObject({
      kind: "hard-stop",
      blocks: "repo-setup: disable-actions:acme/store",
    });
    expect(f.calls.some((c) => c.includes("PUT") || c.startsWith("git push"))).toBe(false);

    answerQuestion(dir, q?.id as string, "keep on");
    const kept = fake(ON);
    expect(await runTargetRepo({ dir }, kept.deps)).toMatchObject({ status: "ready", asked: [] });
    expect(kept.calls.some((c) => c.includes("PUT"))).toBe(false);
    expect(state().target.actions).toBeUndefined();
  });

  it.each(["answer", "contract"])("switches them off once the %s says so", async (by) => {
    if (by === "contract")
      setState({ autonomy: { ...CONFIRMED, authorized: ["disable-actions:acme/store"] } });
    else {
      await runTargetRepo({ dir }, fake(ON).deps);
      answerQuestion(dir, readQuestions(dir)[0]?.id as string, "disable");
    }
    // The first read after the write says off.
    const f = fake();
    expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({ status: "ready" });
    expect(f.calls).toContain(
      "gh api -X PUT repos/acme/store/actions/permissions -F enabled=false",
    );
    expect(state().target.actions).toBe("disabled");
  });

  it("a repeated run keeps what is recorded and cuts no second branch", async () => {
    await runTargetRepo({ dir }, fake().deps);
    const again = fake([["git ls-remote", { out: `abc\trefs/heads/${MIGRATION_BRANCH}\n` }]]);
    const out = await runTargetRepo({ dir }, again.deps);
    expect(out).toMatchObject({ status: "ready", recorded: [] });
    expect(again.calls.some((c) => c.startsWith("git push"))).toBe(false);
    // Already off: not asked again.
    expect(again.calls.some((c) => c.includes("actions/permissions"))).toBe(false);
  });

  it("keeps a migration branch the owner named", async () => {
    setState({}, { branch: "migration/v2" });
    const f = fake();
    const out = await runTargetRepo({ dir }, f.deps);
    expect(out).toMatchObject({ status: "ready", branch: "migration/v2" });
    expect(f.calls).toContain(
      "git push -q origin refs/remotes/origin/main:refs/heads/migration/v2",
    );
  });

  describe("creating it is a hard stop", () => {
    const missing: Array<[string, Reply]> = [
      [
        "gh repo view acme/store --json nameWithOwner",
        {
          exit: 1,
          err: "GraphQL: Could not resolve to a Repository with the name 'acme/store'. (repository)",
        },
      ],
      ["git remote get-url origin", { exit: 2, err: "error: No such remote 'origin'" }],
    ];

    it("without the contract's name for it, parks the question once and creates nothing", async () => {
      const f = fake(missing);
      const out = await runTargetRepo({ dir }, f.deps);
      expect(out).toMatchObject({
        status: "waiting",
        reason: expect.stringContaining("does not authorise"),
      });
      const again = await runTargetRepo({ dir }, f.deps);
      expect(again).toMatchObject({ status: "waiting" });
      const open = readQuestions(dir);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        kind: "hard-stop",
        blocks: "repo-setup: create-repo:acme/store",
      });
      expect(out.status === "waiting" && again.status === "waiting" && again.questionId).toBe(
        open[0]?.id,
      );
      expect(f.calls.some((c) => c.startsWith("gh repo create"))).toBe(false);
      expect(state().target.actions).toBeUndefined();
    });

    it("an authorisation for another repository does not count", async () => {
      setState({ autonomy: { ...CONFIRMED, authorized: ["create-repo:acme/other"] } });
      const f = fake(missing);
      expect((await runTargetRepo({ dir }, f.deps)).status).toBe("waiting");
      expect(f.calls.some((c) => c.startsWith("gh repo create"))).toBe(false);
    });

    it("authorised by name, creates it private and points the checkout at it", async () => {
      setState(
        { autonomy: { ...CONFIRMED, authorized: ["create-repo:acme/store"] } },
        { repo: undefined },
      );
      const f = fake(missing);
      const out = await runTargetRepo({ dir }, f.deps);
      expect(out).toMatchObject({ status: "ready", created: true, repo: "acme/store" });
      expect(f.calls).toContain("gh repo create acme/store --private --add-readme");
      expect(f.calls).toContain("git remote add origin https://github.com/acme/store.git");
      expect(state().target.repo).toBe("acme/store");
    });

    it("a person's answer to the parked question authorises it", async () => {
      const f = fake(missing);
      const parked = await runTargetRepo({ dir }, f.deps);
      if (parked.status !== "waiting") throw new Error("expected waiting");
      expect(answerQuestion(dir, parked.questionId, "create", { by: "owner" }).ok).toBe(true);
      expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({
        status: "ready",
        created: true,
      });
    });

    it("a repository whose existence cannot be read is a failure, never missing", async () => {
      setState({ autonomy: { ...CONFIRMED, authorized: ["create-repo:acme/store"] } });
      const f = fake([
        ["gh repo view acme/store --json nameWithOwner", { exit: 1, err: "dial tcp: i/o timeout" }],
      ]);
      expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("cannot tell whether acme/store exists"),
      });
      expect(f.calls.some((c) => c.startsWith("gh repo create"))).toBe(false);
    });
  });

  describe("preflight", () => {
    it("refuses an unprotected default branch as the branch the run writes to", async () => {
      setState({}, { branch: "main" });
      const f = fake();
      expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining(
          "preflight: the run would write to main, the default branch of acme/store, and it is not protected",
        ),
      });
      expect(state().target.actions).toBeUndefined();
      expect(f.calls.some((c) => c.startsWith("git push"))).toBe(false);
    });

    it("cannot tell is never a pass", async () => {
      setState({}, { branch: "main" });
      const noAdmin = fake([
        [
          "gh api repos/acme/store/branches/main",
          { exit: 1, err: "HTTP 403: Resource not accessible" },
        ],
      ]);
      expect(await runTargetRepo({ dir }, noAdmin.deps)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("protection cannot be read"),
      });
      const noRules = fake([
        ["gh api repos/acme/store/rules/branches/main", { exit: 1, err: "HTTP 500" }],
      ]);
      expect((await runTargetRepo({ dir }, noRules.deps)).status).toBe("failed");
      const noDefault = fake([["gh repo view acme/store --json defaultBranchRef", { out: "\n" }]]);
      expect(await runTargetRepo({ dir }, noDefault.deps)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("default branch of acme/store cannot be read"),
      });
    });

    it("lets the run write to a default branch that is protected, classically or by a ruleset", async () => {
      setState({}, { branch: "main" });
      expect(
        (
          await runTargetRepo(
            { dir },
            fake([["gh api repos/acme/store/branches/main", { out: "true\n" }]]).deps,
          )
        ).status,
      ).toBe("ready");
      const ruleset = fake([
        ["gh api repos/acme/store/rules/branches/main", { out: "deletion,pull_request\n" }],
      ]);
      expect((await runTargetRepo({ dir }, ruleset.deps)).status).toBe("ready");
    });

    it("refuses a credential that says it has no `workflow` scope, and says once when it cannot tell", async () => {
      setState({}, { branch: MIGRATION_BRANCH });
      const headers = (scopes: string) => ({
        out: `HTTP/2.0 200 OK\nAccess-Control-Expose-Headers: X-OAuth-Scopes\n${scopes}\n\n{}`,
      });
      const classic = fake([["gh api -i /", headers("X-Oauth-Scopes: repo, read:org")]]);
      expect(await targetPreflight({ dir }, classic.deps)).toContain(
        "no `workflow` scope (it has: repo, read:org)",
      );
      // The same token with an ssh remote: the push goes with the user's key.
      const over = (url: string) =>
        fake([
          ["gh api -i /", headers("X-Oauth-Scopes: repo, read:org")],
          ["git remote get-url --push --all origin", { out: `${url}\n` }],
        ]);
      const ssh = over("git@github.com:acme/store.git");
      expect(await targetPreflight({ dir }, ssh.deps)).toBeNull();
      const https = over("https://github.com/acme/store.git");
      expect(await targetPreflight({ dir }, https.deps)).toContain("no `workflow` scope");
      const ok = fake([["gh api -i /", headers("X-Oauth-Scopes: repo, workflow")]]);
      expect(await targetPreflight({ dir }, ok.deps)).toBeNull();
      // A fine-grained token or an App: no header. Said, not refused, and said once.
      const unsaid = () => readEvents(dir).filter((e) => e.type === "credential-scope");
      expect(unsaid()).toHaveLength(0);
      for (let i = 0; i < 2; i++)
        expect(
          await targetPreflight({ dir }, fake([["gh api -i /", headers("")]]).deps),
        ).toBeNull();
      expect(unsaid()).toEqual([expect.objectContaining({ scope: "workflow", status: "unknown" })]);
    });

    it("with no branch on record the run writes to the default branch, and is judged so", async () => {
      expect(await targetPreflight({ dir }, fake().deps)).toContain("it is not protected");
      setState({}, { branch: MIGRATION_BRANCH });
      expect(await targetPreflight({ dir }, fake().deps)).toBeNull();
    });
  });

  it("a checkout that points at another repository is a failure", async () => {
    const f = fake([["git remote get-url origin", { out: "git@github.com:acme/other.git\n" }]]);
    expect(await runTargetRepo({ dir }, f.deps)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not acme/store"),
    });
  });

  it("never repeats a remote's address, which can carry a token", async () => {
    const f = fake([
      [
        "git remote get-url origin",
        { out: "https://x-access-token:s3cret@github.com/acme/other.git\n" },
      ],
    ]);
    const out = await runTargetRepo({ dir }, f.deps);
    expect(out.status).toBe("failed");
    expect(JSON.stringify([out, readEvents(dir)])).not.toContain("s3cret");
  });

  it("Actions it cannot switch off stop the run before any push, asked once, until off or kept by a person", async () => {
    setState({ autonomy: { ...CONFIRMED, authorized: ["disable-actions:acme/store"] } });
    const f = fake([
      ["gh api -X PUT", { exit: 1, err: "HTTP 403: Must have admin rights" }],
      ["gh api repos/acme/store/actions/permissions", { out: "true\n" }],
    ]);
    const out = await runTargetRepo({ dir }, f.deps);
    expect(out).toMatchObject({ status: "waiting" });
    expect((await runTargetRepo({ dir }, f.deps)).status).toBe("waiting");
    const mine = readQuestions(dir).filter(
      (q) => q.blocks === "repo-setup: disable-actions:acme/store",
    );
    expect(mine).toHaveLength(1);
    expect(f.calls.some((c) => c.startsWith("git push"))).toBe(false);
    expect(state().target?.actions).toBeUndefined();

    // Switched off by hand: the write is still refused, and the read is what counts.
    const off = fake([
      ["gh api -X PUT", { exit: 1, err: "HTTP 403" }],
      ["gh api repos/acme/store/actions/permissions", { out: "false\n" }],
    ]);
    expect((await runTargetRepo({ dir }, off.deps)).status).toBe("ready");
    expect(state().target.actions).toBe("disabled");
  });

  it("the lockfile decides the package manager; two are asked, none is not npm", async () => {
    const two = await runTargetRepo(
      { dir },
      fake([["git ls-tree", { out: "bun.lock\npackage-lock.json\n" }]]).deps,
    );
    expect(two.status === "ready" && two.asked).toHaveLength(1);
    expect(state().conventions).toBeUndefined();
    const none = await runTargetRepo(
      { dir },
      fake([
        ["git ls-tree", { out: "package.json\n" }],
        ["git show", { out: "{}" }],
      ]).deps,
    );
    expect(none.status === "ready" && none.missing[0]).toContain(
      "no lockfile and no packageManager field",
    );
    expect(state().conventions).toBeUndefined();
    const field = await runTargetRepo(
      { dir },
      fake([
        ["git ls-tree", { out: "package.json\n" }],
        ["git show", { out: '{"packageManager":"pnpm@9.1.0"}' }],
      ]).deps,
    );
    expect(field.status).toBe("ready");
    expect(state().conventions.packageManager).toBe("pnpm");
  });

  it("does not start without a confirmed contract, and calls nothing", async () => {
    setState({ autonomy: {} });
    const f = fake();
    expect((await runTargetRepo({ dir }, f.deps)).status).toBe("failed");
    expect(f.calls).toEqual([]);
  });

  it("reads a repository name from what a form writes", () => {
    expect(repoSlug("acme/store")).toBe("acme/store");
    expect(repoSlug("https://github.com/acme/store.git")).toBe("acme/store");
    expect(repoSlug("git@github.com:acme/store.git")).toBe("acme/store");
    expect(repoSlug("https://gitlab.com/acme/store")).toBeNull();
    expect(repoSlug("store")).toBeNull();
  });
});

describe("the dispatch policy in branch mode", () => {
  let r: ReturnType<typeof rig>;
  beforeEach(() => {
    // origin's default is main; the migration lands on its own branch, and a task works on another.
    r = rig("main", "fix/7-menu");
    git(r.work, "push", "-q", "origin", `HEAD:refs/heads/${MIGRATION_BRANCH}`);
  });
  afterEach(() => r.cleanup());

  const policy = async (): Promise<Policy> => {
    const facts = await repoFacts(r.work, MIGRATION_BRANCH);
    return {
      agent: "fixer",
      tools: { fixer: ["Bash", "Read"], runner: ["Bash", "Read"] },
      worktree: facts.root,
      scratch: r.path,
      dir: r.dir,
      branch: facts.branch,
      pushTo: facts.pushTo,
      aliases: facts.aliases,
      routes: { state: "none" },
    };
  };
  const action = (p: Policy, command: string) => judge("Bash", { command }, p)?.action ?? null;

  it("an agent still cannot merge a PR into the migration branch", async () => {
    const p = await policy();
    expect(p.pushTo).toEqual(["origin"]);
    const merges = [
      "gh pr merge 7",
      "gh pr merge 7 --squash --repo acme/store",
      "gh api -X PUT repos/acme/store/pulls/7/merge",
    ];
    expect(merges.map((c) => action(p, c))).toEqual(merges.map(() => "merge"));
  });

  it("an agent pushes its own branch, never the migration branch", async () => {
    const p = await policy();
    expect(action(p, "git push origin HEAD:refs/heads/fix/7-menu")).toBeNull();
    expect(action(p, `git push origin HEAD:refs/heads/${MIGRATION_BRANCH}`)).toBe("push");
    // A worktree on the migration branch itself may push nowhere.
    git(r.work, "checkout", "-q", MIGRATION_BRANCH);
    expect((await repoFacts(r.work, MIGRATION_BRANCH)).pushTo).toEqual([]);
  });
});
