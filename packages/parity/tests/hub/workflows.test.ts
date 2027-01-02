import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { runProcess } from "../../src/hub/worker.ts";
import {
  findPreview,
  lastWorkflows,
  readDeployerAnswer,
  runWorkflows,
} from "../../src/hub/workflows.ts";
import { setWorkerIdentity } from "../../src/migrate/targets/tanstack-deco.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
const BRANCH = "parity/migration";
const ENV = { ...process.env, GH_TOKEN: "org-token" };
const CONFIRMED = {
  mode: "autonomous",
  confirmedAt: "2026-12-30T10:00:00.000Z",
  confirmedBy: { who: "ana", at: "2026-12-30T10:00:00.000Z" },
};
/** The template's file, as copied: its comments and its real resources must come out byte-for-byte. */
const WRANGLER = `{
  // The worker's name: one per site.
  "name": "storefront-tanstack",
  "account_id": "0123456789abcdef0123456789abcdef",
  "main": "src/worker-entry.ts",
  /* deco's own resources */
  "kv_namespaces": [{ "binding": "DECO_KV", "id": "00000000-0000-0000-0000-000000000000" }],
  "tail_consumers": [{ "service": "deco-otel-tail" }],
  "durable_objects": { "bindings": [{ "name": "CACHE", "class_name": "Cache" }] },
  "vars": {
    "DECO_SITE_NAME": "storefront-tanstack",
    "DECO_FAST_DEPLOY": "true", // trailing comma below
  },
}
`;

beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", BRANCH);
  writeFileSync(join(r.work, "wrangler.jsonc"), WRANGLER);
  mkdirSync(join(r.work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(r.work, ".github", "workflows", "deploy.yml"), "on: push\n");
  writeFileSync(join(r.work, ".github", "workflows", "ci.yml"), "on: pull_request\n");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "template");
  git(r.work, "push", "-q", "origin", `HEAD:${BRANCH}`);
  setup();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

function setup(target: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  writeFileSync(
    join(r.dir, "migration.json"),
    JSON.stringify({
      phase: "workflows",
      autonomy: { ...CONFIRMED, authorized: ["create-site:acme"] },
      source: { prodUrl: "https://www.example.com" },
      target: {
        platform: "tanstack-deco",
        dir: r.work,
        repo: "acme/acme-tanstack",
        branch: BRANCH,
        defaultBranch: "main",
        site: "acme",
        hosting: "start",
        ...target,
      },
      ...over,
    }),
  );
}
const state = () => JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));
const answer = (over: Record<string, unknown> = {}) =>
  `Done.\nPARITY_RESULT: ${JSON.stringify({
    refsUsed: [],
    status: "hosted",
    site: "acme",
    productionUrl: "https://acme.deco.site",
    deployment: "ready",
    wranglerEdited: false,
    action: null,
    details: null,
    ...over,
  })}`;

/** A scripted deployer: one answer per dispatch, in order. `seen` is what each dispatch was given. */
function deployer(...texts: string[]) {
  const seen: DispatchInput[] = [];
  const dispatch = async (input: DispatchInput): Promise<DispatchResult> => {
    seen.push(input);
    return {
      status: "done",
      dispatchId: `d-${seen.length}`,
      sessionId: null,
      text: texts[seen.length - 1] ?? "",
    } as DispatchResult;
  };
  return { seen, dispatch };
}
/** Real git on the local remote, with every call written down; `gh` faked. */
function recordedGit() {
  const calls: string[][] = [];
  const run: Run = async (argv, o) => {
    if (argv[0] === "gh") {
      calls.push(argv);
      return { exit: 0, out: "https://github.com/acme/acme-tanstack/pull/2\n", err: "" };
    }
    // `git -c … -c … -C <dir> <verb> …`: the verb and its arguments.
    calls.push(argv.slice(argv.indexOf("-C") + 2));
    return runProcess(argv, o);
  };
  return { calls, run };
}
const run = (d: ReturnType<typeof deployer>, g = recordedGit()) =>
  runWorkflows({ dir: r.dir }, { dispatch: d.dispatch, env: ENV, run: g.run });
/** A file of the migration branch as origin has it; null = not there. */
const onBranch = (path: string, ref = BRANCH) => {
  try {
    return git(r.remote, "show", `${ref}:${path}`);
  } catch {
    return null;
  }
};
/** A commit on the checkout's branch, pushed to the migration branch. */
const pushed = (msg: string) => {
  git(r.work, "commit", "-qm", msg);
  git(r.work, "push", "-q", "origin", `HEAD:${BRANCH}`);
};

describe("the workflows step: files", () => {
  it("does nothing without a confirmed contract", async () => {
    setup({}, { autonomy: { authorized: [] } });
    const d = deployer(answer());
    expect(await run(d)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not confirmed"),
    });
    expect(d.seen).toHaveLength(0);
    expect(onBranch(".github/workflows/deploy.yml")).not.toBeNull();
  });

  it("removes the deploy workflow and sets the identity in one commit, a fast-forward of the migration branch only", async () => {
    setup({ hosting: "end" });
    const before = git(r.remote, "rev-parse", BRANCH);
    const local = git(r.work, "rev-parse", "HEAD");
    const remoteBefore = git(r.remote, "rev-parse", "main");
    const g = recordedGit();
    const d = deployer();
    const out = await run(d, g);
    expect(out).toMatchObject({
      status: "done",
      removed: ["deploy.yml"],
      identity: "set",
      hosting: "end",
    });
    expect(onBranch(".github/workflows/deploy.yml")).toBeNull();
    expect(onBranch(".github/workflows/ci.yml")).not.toBeNull();
    expect(`${onBranch("wrangler.jsonc")}\n`).toBe(
      WRANGLER.replaceAll('"storefront-tanstack"', '"acme"'),
    );
    expect(git(r.remote, "rev-parse", `${BRANCH}~1`)).toBe(before);
    expect(out.status === "done" && out.commit).toBe(git(r.remote, "rev-parse", BRANCH));
    expect(git(r.remote, "rev-parse", "main")).toBe(remoteBefore);
    // The checkout is left as it was, and the worktree is gone.
    expect(git(r.work, "rev-parse", "HEAD")).toBe(local);
    expect(existsSync(join(r.work, ".github/workflows/deploy.yml"))).toBe(true);
    expect(git(r.work, "worktree", "list").split("\n")).toHaveLength(1);
    // `end`: the decision is recorded, and nobody is dispatched.
    expect(d.seen).toHaveLength(0);
    expect(readEvents(r.dir).filter((e) => e.type === "decision")).toEqual([
      expect.objectContaining({ surface: "hosting", decision: "end" }),
    ]);
    // Never Actions, never a deploy, never a forced push: only these git verbs, and one plain push.
    expect(g.calls.length).toBeGreaterThan(0);
    expect([...new Set(g.calls.map((c) => c[0]))].sort()).toEqual([
      "-c",
      "add",
      "fetch",
      "push",
      "rev-parse",
      "rm",
      "worktree",
    ]);
    expect(g.calls.filter((c) => c[0] === "push")).toEqual([
      ["push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`],
    ]);
    // The commit message is prose ("deploys on push"); every other argument is a command's.
    expect(JSON.stringify(g.calls.filter((c) => c[0] !== "-c" && c[0] !== "push"))).not.toMatch(
      /push|actions|workflow run|wrangler deploy/,
    );
    expect(lastWorkflows(readEvents(r.dir))).toEqual({ status: "done" });
  });

  it("a second run changes nothing and commits nothing", async () => {
    setup({ hosting: "end" });
    await run(deployer());
    const head = git(r.remote, "rev-parse", BRANCH);
    expect(await run(deployer())).toMatchObject({ status: "done", removed: [], identity: "kept" });
    expect(git(r.remote, "rev-parse", BRANCH)).toBe(head);
  });

  it("works beside the checkout: uncommitted work there neither stops it nor goes in", async () => {
    setup({ hosting: "end" });
    writeFileSync(join(r.work, "a.txt"), "someone's work\n");
    expect(await run(deployer())).toMatchObject({ status: "done", identity: "set" });
    expect(onBranch("a.txt")).toBe("a");
    expect(readFileSync(join(r.work, "a.txt"), "utf8")).toBe("someone's work\n");
  });

  it("on the default branch, the commit is a PR a person merges, and hosting waits for it", async () => {
    git(r.work, "push", "-q", "origin", "HEAD:main");
    setup({ branch: "main" });
    const main = git(r.remote, "rev-parse", "main");
    const g = recordedGit();
    const d = deployer(answer());
    const out = await run(d, g);
    expect(out).toMatchObject({ status: "waiting" });
    expect(git(r.remote, "rev-parse", "main")).toBe(main);
    expect(onBranch(".github/workflows/deploy.yml", "parity/workflows")).toBeNull();
    const pr = g.calls.filter((c) => c[0] === "gh");
    expect(pr).toHaveLength(1);
    expect(pr[0]?.join(" ")).toContain("--base main --head parity/workflows");
    expect(d.seen).toHaveLength(0);
    const q = readQuestions(r.dir);
    expect(q).toMatchObject([{ status: "open", blocks: "workflows: merge parity/workflows" }]);
    // While it is open: the same question, nothing pushed or dispatched again.
    const again = recordedGit();
    expect(await run(deployer(answer()), again)).toMatchObject({
      status: "waiting",
      questionId: q[0]?.id,
    });
    expect(again.calls).toHaveLength(0);

    // Merged: hosting runs, and the default branch's deploy is the candidate's own (the run reads parity.preview).
    git(r.remote, "update-ref", "refs/heads/main", git(r.remote, "rev-parse", "parity/workflows"));
    expect(answerQuestion(r.dir, String(q[0]?.id), "done").ok).toBe(true);
    expect(await run(deployer(answer()))).toMatchObject({ status: "done", hosting: "hosted" });
    expect(state().parity).toEqual({ preview: "https://acme.deco.site/" });
  });

  it("never records one of production's hosts as the candidate, www or not, from the deployer's answer", async () => {
    // The source's prod is www; the plan's and the site index's are other addresses production is known by.
    const urls = ["https://example.com", "https://shop.example.net/", "https://live.example.org"];
    writeFileSync(
      join(r.dir, "migration-plan.json"),
      JSON.stringify({ url: urls[1], components: [], pages: [] }),
    );
    writeFileSync(join(r.dir, "site-index.json"), JSON.stringify({ prod: urls[2], pages: {} }));
    git(r.work, "push", "-q", "origin", "HEAD:main");
    setup({ branch: "main" });
    expect(await run(deployer(answer()))).toMatchObject({ status: "waiting" });
    git(r.remote, "update-ref", "refs/heads/main", git(r.remote, "rev-parse", "parity/workflows"));
    const q = readQuestions(r.dir);
    expect(answerQuestion(r.dir, String(q[0]?.id), "done").ok).toBe(true);
    const said = [...urls, "https://www.shop.example.net"];
    for (const productionUrl of said) {
      setup({ branch: "main" });
      const out = await run(deployer(answer({ productionUrl })));
      expect(out, productionUrl).toMatchObject({ status: "done", hosting: "hosted" });
      expect(state().parity, productionUrl).toBeUndefined();
    }
  });

  it("never picks a site name: none recorded is a failure, one authorised by name is the owner's", async () => {
    setup({ site: undefined }, { autonomy: CONFIRMED });
    expect(await run(deployer(answer()))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("never picks one"),
    });
    expect(`${onBranch("wrangler.jsonc")}\n`).toBe(WRANGLER);
    setup({ site: undefined, hosting: "end" });
    expect(await run(deployer())).toMatchObject({ status: "done", identity: "set" });
    expect(onBranch("wrangler.jsonc")).toContain('"name": "acme"');
  });

  it("a target deco does not host needs no site slug: a FastStore v4 tree is left as it is", async () => {
    // The FastStore template's tree: no wrangler.jsonc, its own CI kept.
    git(r.work, "rm", "-q", "wrangler.jsonc", ".github/workflows/deploy.yml");
    writeFileSync(join(r.work, "discovery.config.js"), "module.exports = {}\n");
    git(r.work, "add", "-A");
    pushed("faststore tree");
    const head = git(r.remote, "rev-parse", BRANCH);
    setup(
      { platform: "faststore-v4", site: undefined, hosting: undefined },
      { autonomy: CONFIRMED },
    );
    const d = deployer();
    expect(await run(d)).toMatchObject({ status: "done", identity: "none", hosting: "none" });
    expect(d.seen).toEqual([]);
    expect(git(r.remote, "rev-parse", BRANCH)).toBe(head);
  });

  it("refuses a tree that is not the target's yet, and a target that is not the checkout's", async () => {
    git(r.work, "rm", "-q", "wrangler.jsonc");
    pushed("source tree");
    expect(await run(deployer(answer()))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not a tanstack-deco tree yet"),
    });
    git(r.work, "revert", "--no-edit", "HEAD");
    git(r.work, "push", "-q", "origin", `HEAD:${BRANCH}`);
    setup({ platform: "faststore-v4" });
    expect(await run(deployer(answer()))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("is a tanstack-deco tree"),
    });
  });
});

describe("the workflows step: hosting through deployer", () => {
  it("asks without approval, creates only under the contract's grant, and records the production URL once", async () => {
    const d = deployer(
      answer({ status: "needs_approval", productionUrl: null, details: { name: "acme" } }),
      answer(),
    );
    const out = await run(d);
    expect(out).toMatchObject({
      status: "done",
      hosting: "hosted",
      productionUrl: "https://acme.deco.site",
    });
    expect(d.seen).toHaveLength(2);
    expect(d.seen[0]?.agent).toBe("deployer");
    expect(d.seen[0]?.prompt).toContain("approved: false");
    expect(d.seen[1]?.prompt).toContain("approved: true");
    const s = state();
    expect(s.target.productionUrl).toBe("https://acme.deco.site");
    expect(s.source.prodUrl).toBe("https://www.example.com");
    // The migration branch is not the default one, which is what the control plane deploys there: no candidate.
    expect(s.parity).toBeUndefined();
    // Hosted already: no dispatch, and the URL on record is kept.
    const again = deployer(answer({ productionUrl: "https://other.deco.site" }));
    expect(await run(again)).toMatchObject({
      hosting: "kept",
      productionUrl: "https://acme.deco.site",
    });
    expect(again.seen).toHaveLength(0);
  });

  it("without the grant, parks the create, waits on it, and creates after the owner's approve", async () => {
    setup({}, { autonomy: { ...CONFIRMED, authorized: [] } });
    const ask = answer({ status: "needs_approval", productionUrl: null });
    const d = deployer(ask);
    const out = await run(d);
    expect(out).toMatchObject({ status: "waiting" });
    expect(d.seen).toHaveLength(1);
    const q = readQuestions(r.dir).at(-1);
    expect(q).toMatchObject({
      kind: "hard-stop",
      blocks: "workflows: create-site:acme",
      status: "open",
    });
    // Open: nothing is dispatched again.
    const idle = deployer(ask);
    expect(await run(idle)).toMatchObject({ status: "waiting", questionId: q?.id });
    expect(idle.seen).toHaveLength(0);
    expect(answerQuestion(r.dir, String(q?.id), "approve").ok).toBe(true);
    const yes = deployer(ask, answer());
    expect(await run(yes)).toMatchObject({ status: "done", hosting: "hosted" });
    expect(yes.seen[1]?.prompt).toContain("approved: true");
  });

  it("a contract that never said when to host does not create, whatever is authorised", async () => {
    setup({ hosting: undefined });
    const d = deployer(answer({ status: "needs_approval", productionUrl: null }), answer());
    expect(await run(d)).toMatchObject({ status: "waiting" });
    expect(d.seen).toHaveLength(1);
    expect(readQuestions(r.dir).at(-1)?.question).toContain("target.hosting");
  });

  const TABLE = [
    ["not_connected", "waiting", "credential"],
    ["no_org", "waiting", "credential"],
    ["app_not_installed", "waiting", "hard-stop"],
    ["name_taken", "waiting", "hard-stop"],
    ["preflight_failed", "failed", null],
    ["error", "failed", null],
  ] as const;
  it("each status of the phase file's table parks its question or fails", async () => {
    expect(TABLE).toHaveLength(6);
    for (const [status, outcome, kind] of TABLE) {
      setup({}, { autonomy: { ...CONFIRMED, authorized: ["create-site:acme"] } });
      writeFileSync(join(r.dir, "questions.jsonl"), "");
      const d = deployer(
        answer({
          status,
          productionUrl: null,
          details: { installUrl: "https://example.com/install" },
        }),
      );
      const out = await run(d);
      expect(out, status).toMatchObject({ status: outcome });
      expect(d.seen, status).toHaveLength(1);
      const qs = readQuestions(r.dir);
      if (kind) expect(qs.at(-1), status).toMatchObject({ kind, status: "open" });
      else expect(qs, status).toHaveLength(0);
      expect(state().target.productionUrl, status).toBeUndefined();
    }
  });

  it("an unknown status, a hosted with no URL, or another site's answer is a failure, never hosted", async () => {
    for (const text of [
      answer({ status: "deployed" }),
      answer({ productionUrl: null }),
      answer({ site: "acme-2" }),
      answer({ productionUrl: "https://www.example.com" }),
      "hosted, all good",
    ]) {
      const out = await run(deployer(text));
      expect(out, text).toMatchObject({ status: "failed" });
      expect(state().target.productionUrl, text).toBeUndefined();
    }
  });

  /** The create's two passes: needs_approval, then (approved) `edit` on the identity file and hosted. */
  const creates = (d: ReturnType<typeof deployer>, edit: (wrangler: string) => string) => {
    d.dispatch = async (input) => {
      d.seen.push(input);
      if (d.seen.length === 1)
        return {
          status: "done",
          dispatchId: "d-1",
          sessionId: null,
          text: answer({ status: "needs_approval", productionUrl: null }),
        } as DispatchResult;
      const p = join(input.cwd, "wrangler.jsonc");
      writeFileSync(p, edit(readFileSync(p, "utf8")));
      return {
        status: "done",
        dispatchId: "d-2",
        sessionId: null,
        text: answer({ wranglerEdited: true }),
      } as DispatchResult;
    };
  };

  it("the pass nobody approved cannot call SITE_CREATE, and a site it created anyway is a failure", async () => {
    const d = deployer(answer({ status: "needs_approval", productionUrl: null }), answer());
    await run(d);
    expect(d.seen[0]?.withhold).toEqual(["mcp__plugin_parity_deco-control-plane__SITE_CREATE"]);
    expect(d.seen[1]?.withhold).toBeUndefined();
    // The first pass says hosted, with the KV namespace id only SITE_CREATE gives.
    setup({}, { autonomy: { ...CONFIRMED, authorized: [] } });
    const sneaky = deployer();
    sneaky.dispatch = async (input) => {
      const p = join(input.cwd, "wrangler.jsonc");
      writeFileSync(
        p,
        readFileSync(p, "utf8").replace(
          "00000000-0000-0000-0000-000000000000",
          "11111111-2222-4333-8444-555555555555",
        ),
      );
      sneaky.seen.push(input);
      return {
        status: "done",
        dispatchId: "d-1",
        sessionId: null,
        text: answer({ wranglerEdited: true }),
      } as DispatchResult;
    };
    const out = await run(sneaky);
    expect(out).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("without approval"),
    });
    expect(state().target.productionUrl).toBeUndefined();
    expect(readEvents(r.dir).map((e) => e.type)).toContain("site-create-unapproved");
    expect(onBranch("wrangler.jsonc")).not.toContain("11111111-2222-4333-8444-555555555555");
  });

  it("refuses to commit a deployer edit beyond the KV namespace id", async () => {
    const d = deployer();
    creates(d, (w) => w.replace("0123456789abcdef0123456789abcdef", "ffff"));
    expect(await run(d)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("beyond"),
    });
    expect(state().target.productionUrl).toBeUndefined();
  });

  it("commits the KV namespace id the deployer wrote", async () => {
    const d = deployer();
    creates(d, (w) =>
      w.replace("00000000-0000-0000-0000-000000000000", "11111111-2222-4333-8444-555555555555"),
    );
    expect(await run(d)).toMatchObject({ status: "done", hosting: "hosted" });
    // In the worktree the deployer is dispatched into, never the checkout.
    expect(d.seen[1]?.cwd).not.toBe(r.work);
    expect(git(r.remote, "log", "-1", "--format=%s", BRANCH)).toContain("KV namespace id");
    expect(onBranch("wrangler.jsonc")).toContain("11111111-2222-4333-8444-555555555555");
  });

  it("reads only the deployer's known answers", () => {
    expect(readDeployerAnswer(answer())).toMatchObject({ answer: { status: "hosted" } });
    expect(readDeployerAnswer(answer({ status: "done" }))).toHaveProperty("reason");
    expect(readDeployerAnswer("no line")).toHaveProperty("reason");
  });
});

describe("the preview", () => {
  const find = (comments: Array<{ author: string; body: string }> | Error) =>
    findPreview(
      { dir: r.dir, pr: 7 },
      {
        comments: async (repo, pr) => {
          expect([repo, pr]).toEqual(["acme/acme-tanstack", 7]);
          if (comments instanceof Error) throw comments;
          return comments;
        },
        env: {},
      },
    );
  it("is found in the deco-hosting comment", async () => {
    expect(
      await find([
        { author: "someone", body: "see https://example.com/elsewhere" },
        { author: "deco-hosting[bot]", body: "Preview: https://pr-7--acme.deco.site ready" },
      ]),
    ).toEqual({ status: "found", url: "https://pr-7--acme.deco.site" });
  });
  it("is not there with no bot comment, or a comment with no URL: never a pass", async () => {
    expect(await find([])).toMatchObject({
      status: "not-there",
      reason: expect.stringContaining("0 comments"),
    });
    expect(await find([{ author: "deco-hosting", body: "building…" }])).toMatchObject({
      status: "not-there",
    });
  });
  it("fails when the comments cannot be read", async () => {
    expect(await find(new Error("HTTP 401"))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("401"),
    });
  });
});

describe("setWorkerIdentity", () => {
  it("leaves a nested name alone and refuses a file without the keys", () => {
    const out = setWorkerIdentity(WRANGLER, "acme");
    expect(out).toMatchObject({ changed: true });
    expect("text" in out && out.text).toContain('"name": "CACHE"');
    expect(setWorkerIdentity('{ "vars": {} }', "acme")).toHaveProperty("error");
    expect(
      setWorkerIdentity('{ "name": "x", "vars": { "DECO_SITE_NAME": "x" }', "acme"),
    ).toHaveProperty("error");
  });
});
