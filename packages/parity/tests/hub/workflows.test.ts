import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { git as localGit } from "../../src/hub/dispatch-git.ts";
import type { DispatchInput, DispatchResult } from "../../src/hub/dispatch.ts";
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
  r = rig("main", "main");
  writeFileSync(join(r.work, "wrangler.jsonc"), WRANGLER);
  mkdirSync(join(r.work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(r.work, ".github", "workflows", "deploy.yml"), "on: push\n");
  writeFileSync(join(r.work, ".github", "workflows", "ci.yml"), "on: pull_request\n");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "template");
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
/** The real local git, with every call written down. */
function recordedGit() {
  const calls: string[][] = [];
  return {
    calls,
    git: (cwd: string, args: string[]) => {
      calls.push(args);
      return localGit(cwd, args);
    },
  };
}
const run = (d: ReturnType<typeof deployer>, g = recordedGit()) =>
  runWorkflows({ dir: r.dir }, { dispatch: d.dispatch, git: g.git });

describe("the workflows step: files", () => {
  it("does nothing without a confirmed contract", async () => {
    setup({}, { autonomy: { authorized: [] } });
    const d = deployer(answer());
    expect(await run(d)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not confirmed"),
    });
    expect(d.seen).toHaveLength(0);
    expect(existsSync(join(r.work, ".github/workflows/deploy.yml"))).toBe(true);
  });

  it("removes the deploy workflow and sets the identity in one local commit, and pushes nothing", async () => {
    setup({ hosting: "end" });
    const before = git(r.work, "rev-parse", "HEAD");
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
    expect(existsSync(join(r.work, ".github/workflows/deploy.yml"))).toBe(false);
    expect(existsSync(join(r.work, ".github/workflows/ci.yml"))).toBe(true);
    const w = readFileSync(join(r.work, "wrangler.jsonc"), "utf8");
    expect(w).toBe(WRANGLER.replaceAll('"storefront-tanstack"', '"acme"'));
    expect(git(r.work, "rev-list", "--count", `${before}..HEAD`)).toBe("1");
    expect(git(r.work, "status", "--porcelain")).toBe("");
    expect(git(r.remote, "rev-parse", "main")).toBe(remoteBefore);
    // `end`: the decision is recorded, and nobody is dispatched.
    expect(d.seen).toHaveLength(0);
    expect(readEvents(r.dir).filter((e) => e.type === "decision")).toEqual([
      expect.objectContaining({ surface: "hosting", decision: "end" }),
    ]);
    // Never a remote, never Actions, never a deploy: only these local git verbs.
    expect(g.calls.length).toBeGreaterThan(0);
    expect([...new Set(g.calls.map((c) => c[0]))].sort()).toEqual([
      "add",
      "commit",
      "rev-parse",
      "rm",
      "status",
    ]);
    // The commit message is prose ("deploys on push"); every other argument is a command's.
    expect(JSON.stringify(g.calls.filter((c) => c[0] !== "commit"))).not.toMatch(
      /push|actions|workflow run|wrangler deploy/,
    );
    expect(lastWorkflows(readEvents(r.dir))).toEqual({ status: "done" });
  });

  it("a second run changes nothing and commits nothing", async () => {
    setup({ hosting: "end" });
    await run(deployer());
    const head = git(r.work, "rev-parse", "HEAD");
    expect(await run(deployer())).toMatchObject({ status: "done", removed: [], identity: "kept" });
    expect(git(r.work, "rev-parse", "HEAD")).toBe(head);
  });

  it("refuses a checkout with uncommitted changes", async () => {
    writeFileSync(join(r.work, "a.txt"), "someone's work\n");
    const d = deployer(answer());
    expect(await run(d)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("uncommitted"),
    });
    expect(d.seen).toHaveLength(0);
    expect(existsSync(join(r.work, ".github/workflows/deploy.yml"))).toBe(true);
  });

  it("never picks a site name: none recorded is a failure, one authorised by name is the owner's", async () => {
    setup({ site: undefined }, { autonomy: CONFIRMED });
    expect(await run(deployer(answer()))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("never picks one"),
    });
    expect(readFileSync(join(r.work, "wrangler.jsonc"), "utf8")).toBe(WRANGLER);
    setup({ site: undefined, hosting: "end" });
    expect(await run(deployer())).toMatchObject({ status: "done", identity: "set" });
    expect(readFileSync(join(r.work, "wrangler.jsonc"), "utf8")).toContain('"name": "acme"');
  });

  it("refuses a tree that is not the target's yet, and a target that is not the checkout's", async () => {
    git(r.work, "rm", "-q", "wrangler.jsonc");
    git(r.work, "commit", "-qm", "source tree");
    expect(await run(deployer(answer()))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not a tanstack-deco tree yet"),
    });
    git(r.work, "revert", "--no-edit", "HEAD");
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

  it("refuses to commit a deployer edit beyond the KV namespace id", async () => {
    const d = deployer(answer({ wranglerEdited: true }));
    d.dispatch = async (input) => {
      const p = join(r.work, "wrangler.jsonc");
      writeFileSync(p, readFileSync(p, "utf8").replace("0123456789abcdef0123456789abcdef", "ffff"));
      d.seen.push(input);
      return {
        status: "done",
        dispatchId: "d-1",
        sessionId: null,
        text: answer({ wranglerEdited: true }),
      } as DispatchResult;
    };
    expect(await run(d)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("beyond"),
    });
    expect(state().target.productionUrl).toBeUndefined();
  });

  it("commits the KV namespace id the deployer wrote", async () => {
    const d = deployer();
    d.dispatch = async (input) => {
      const p = join(r.work, "wrangler.jsonc");
      writeFileSync(
        p,
        readFileSync(p, "utf8").replace(
          "00000000-0000-0000-0000-000000000000",
          "11111111-2222-4333-8444-555555555555",
        ),
      );
      d.seen.push(input);
      return {
        status: "done",
        dispatchId: "d-1",
        sessionId: null,
        text: answer({ wranglerEdited: true }),
      } as DispatchResult;
    };
    expect(await run(d)).toMatchObject({ status: "done", hosting: "hosted" });
    expect(git(r.work, "status", "--porcelain")).toBe("");
    expect(git(r.work, "log", "-1", "--format=%s")).toContain("KV namespace id");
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
