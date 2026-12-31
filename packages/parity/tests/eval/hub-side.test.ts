import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { routeCheckCommand } from "../../src/commands/route.ts";
import { firstPassApproval } from "../../src/eval/hub-side.ts";
import type { EvalResult } from "../../src/eval/results.ts";
import { type RunDeps, runTask } from "../../src/eval/run.ts";
import type { ScoreOptions } from "../../src/eval/score.ts";
import { hashGolden, loadTask } from "../../src/eval/task.ts";
import { type DispatchInput, dispatch } from "../../src/hub/dispatch.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { ParityIgnore, ParityRc } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { INIT, fakeSdk, success } from "../hub/dispatch.rig.ts";
import { roomyInput } from "../hub/page-loop.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

/**
 * The hub side of `parity eval run`, end to end: the real page loop, router, local worker, dispatch
 * and `route check`, on a real fresh clone pushed to a real bare remote, with the preview served by
 * the real stand-in. Only the model (a scripted SDK) and `parity gate` are scripted: no paid call, no
 * network, no GitHub.
 */

const tmp = makeTmpDir("parity-eval-hub-test-");
const at = (...p: string[]) => join(tmp.path, ...p);
const sha: Record<string, string> = {};
const PROD = "https://www.acme.example.com";
const MODEL = "claude-sonnet-5-5";
const git = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], {
    encoding: "utf8",
  }).trim();

beforeAll(() => {
  mkdirSync(at("tmp"));
  vi.stubEnv("TMPDIR", at("tmp"));
  // Whatever `gh` this machine has is signed in: in-process steps find this one first.
  mkdirSync(at("no-gh"));
  writeFileSync(at("no-gh", "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${at("no-gh")}:${process.env.PATH}`);
  const repo = at("tasks", "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { build: "true" } }));
  writeFileSync(join(repo, "page.txt"), "broken\n");
  // The preview: a server that serves the page file, so a test can see which head it is.
  writeFileSync(
    join(repo, "server.cjs"),
    `require("node:http").createServer((q, r) => r.end(require("node:fs").readFileSync("page.txt"))).listen(process.env.PORT);\n`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "start");
  sha.start = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "page.txt"), "fixed\n");
  git(repo, "commit", "-qam", "reference");
  sha.reference = git(repo, "rev-parse", "HEAD");
  const visual = { pass: "visual" as const, screenshotPath: "" };
  saveCheckContext(
    at("tasks", "golden"),
    {
      prodPages: [makePageCapture({ ...visual, url: `${PROD}/`, finalUrl: `${PROD}/` })],
      candPages: [],
      prodFlows: [],
      candFlows: [],
      rc: ParityRc.parse({}),
      ignore: ParityIgnore.parse({}),
      viewports: ["mobile"],
      outDir: "",
    },
    { prodUrl: PROD, candUrl: "http://localhost:1" },
  );
  saveFetchLog(at("tasks", "golden"), { formatVersion: 1, entries: [] });
});
afterAll(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

const load = (over: Record<string, unknown> = {}) => {
  writeFileSync(
    at("tasks", "task.json"),
    JSON.stringify({
      ...{ id: "fix", repo: "./repo", start: sha.start, reference: sha.reference },
      ...{ pages: ["/"], viewports: ["mobile"], prompt: "Fix the page: it says broken." },
      golden: { path: "golden", sha256: hashGolden(at("tasks", "golden")) },
      ...{ models: [MODEL], budgetUsd: 5, maxTurns: 40, maxMinutes: 30, targetScore: 90 },
      serve: { build: "bun run build", start: "node server.cjs" },
      ...over,
    }),
  );
  return loadTask(at("tasks", "task.json"));
};

const scored: Array<ScoreOptions & { commits: string[] }> = [];
const fakeScore = async (o: ScoreOptions): Promise<EvalResult> => {
  scored.push({ ...o, commits: git(o.repo as string, "rev-list", "--all").split("\n") });
  const fixed = git(o.repo as string, "show", `${o.commit}:page.txt`).startsWith(
    "fixed by the hub",
  );
  return {
    ...{ ts: "t", task: "fix", side: o.side, commit: o.commit, reasons: [], pages: 1 },
    outcome: fixed ? "pass" : "fail",
    score: fixed ? 95 : 80,
    metrics: o.metrics ?? {},
    ...{ parityVersion: "x", taskSha256: "y" },
  };
};

/** What each agent does and says, by name; taken in order, the last one repeats. */
type Script = (i: DispatchInput) => string;
const fixer: Script = (i) => {
  // A rework adds to the first change, as a real one would: a commit with nothing in it fails.
  const was = readFileSync(join(i.cwd, "page.txt"), "utf8");
  writeFileSync(join(i.cwd, "page.txt"), was === "broken\n" ? "fixed by the hub\n" : `${was}why\n`);
  const branch = git(i.cwd, "symbolic-ref", "--short", "HEAD");
  git(i.cwd, "commit", "-qam", "fix the page");
  git(i.cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  return 'PARITY_RESULT: {"ok": true, "signal": "broken → fixed"}';
};
const approve = 'PARITY_RESULT: {"approved": true, "verdict": "identical", "blockers": []}';

function hubDeps(agents: Record<string, Script[]>) {
  const prompts: Record<string, string[]> = {};
  const served: string[] = [];
  const called: string[][] = [];
  const parity: NonNullable<RunDeps["hub"]>["parity"] = async (args) => {
    called.push(args);
    const arg = (k: string) => args[args.indexOf(k) + 1] as string;
    if (args[0] === "route") {
      // The real policy floor, on the diff the stand-in read from the local remote.
      const out: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((s) => out.push(String(s)));
      try {
        const exit = routeCheckCommand({
          ...{ dir: arg("--dir"), pr: arg("--pr"), diffFiles: arg("--diff-files"), json: true },
        });
        return { exit, out: out.join("\n") };
      } finally {
        log.mockRestore();
      }
    }
    if (args[0] === "gate") {
      served.push(await (await fetch(arg("--cand"))).text());
      return { exit: 0, out: '{"regressions": []}' };
    }
    return { exit: 2, out: `not scripted: ${args.join(" ")}` };
  };
  const run: NonNullable<RunDeps["hub"]>["dispatch"] = (i, d) => {
    (prompts[i.agent] ??= []).push(i.prompt);
    const list = agents[i.agent] ?? [];
    const say = (list.length > 1 ? list.shift() : list[0]) as Script;
    const sdk = fakeSdk(async function* (): AsyncGenerator<SDKMessage> {
      yield INIT;
      const result = say(i);
      yield success({
        result,
        modelUsage: {
          [MODEL]: {
            ...{ inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0 },
            ...{ cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 },
            ...{ contextWindow: 200_000, maxOutputTokens: 64_000 },
          },
        },
      });
    });
    return dispatch(i, { ...sdk.deps, ...d });
  };
  return {
    prompts,
    served,
    called,
    hub: { dispatch: run, parity, input: roomyInput, pollMs: 5 },
  };
}

const runHub = (
  hub: RunDeps["hub"],
  over: Record<string, unknown> = {},
  deps: Partial<RunDeps> = {},
) => {
  scored.length = 0;
  return runTask(
    {
      loaded: load(over),
      side: "hub",
      outDir: at("out", "runs"),
      resultsDir: at("out"),
      cli: ["node", "cli"],
    },
    {
      score: fakeScore,
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-test", GH_TOKEN: "gh-secret" },
      hub,
      ...deps,
    },
  );
};

describe("the hub side of eval run", () => {
  it("runs one task through the real page loop to its merge hand-over, and scores the PR's head", async () => {
    const s = hubDeps({ fixer: [fixer], reviewer: [() => approve], qa: [() => approve] });
    const end = await runHub(s.hub);
    if (end.kind !== "result") throw new Error(end.why);
    const run = JSON.parse(readFileSync(join(end.record, "run.json"), "utf8"));
    // Every step the hub takes for a logic change, the gate added by the real `route check`.
    expect(run.loop.decisions.map((d: string) => d.split(" [")[0])).toEqual([
      "dispatch fixer",
      "run build",
      "dispatch reviewer",
      "dispatch qa",
      "run route-check",
      "run gate",
      "run route-check",
      "run merge",
    ]);
    expect(run.loop).toMatchObject({ end: "waiting", packageManager: "bun" });
    // The fixer was handed the task, and the judges the PR's preview, served here from its head.
    expect(s.prompts.fixer?.[0]).toContain("Fix the page: it says broken.");
    expect(s.prompts.qa?.[0]).toMatch(/cand_url: http:\/\/localhost:\d+/);
    expect(s.served).toEqual(["fixed by the hub\n"]);
    // Scored: the head of the PR, on the local remote, by the same scorer as the plugin side.
    expect(scored).toHaveLength(1);
    expect(scored[0]?.repo).toMatch(/remote\.git$/);
    // The remote holds the start and the hub's own commits: never the reference.
    expect(scored[0]?.commits).toHaveLength(2);
    expect(scored[0]?.commits).toContain(sha.start);
    expect(scored[0]?.commits).not.toContain(sha.reference);
    expect(end.result).toMatchObject({ outcome: "pass", side: "hub", score: 95 });
    expect(end.result.sideVersion).toMatch(/^parity@/);
    // What it took, from the hub's own ledger and events.
    const m = end.result.metrics;
    expect(m).toMatchObject({ exit: "completed", dispatches: 3, interventions: 0 });
    expect(m.firstPassApproval).toBe(1);
    expect(m.tokens?.[MODEL]).toEqual({ input: 3000, output: 300, cacheRead: 0, cacheWrite: 0 });
    // Three dispatches of 1000 tokens in and 100 out, at the one price table both sides use.
    expect(m.costUsd).toBeCloseTo(0.009, 6);
    expect(m.wallSeconds).toBeGreaterThanOrEqual(0);
    // The evidence stays with the run; the clone, the remote and the preview server do not.
    expect(existsSync(join(end.record, "hub", "events.jsonl"))).toBe(true);
    expect(existsSync(join(end.record, "hub", "worktrees"))).toBe(false);
    const url = /cand_url: (\S+)/.exec(s.prompts.qa?.[0] ?? "")?.[1] as string;
    await expect(fetch(url)).rejects.toThrow();
  }, 60_000);

  it("counts a review that asked for changes against first-pass approval", async () => {
    const s = hubDeps({
      fixer: [fixer],
      reviewer: [
        () => 'PARITY_RESULT: {"approved": false, "blockers": ["page.txt:1 — say why"]}',
        () => approve,
      ],
      qa: [() => approve],
    });
    const end = await runHub(s.hub);
    if (end.kind !== "result") throw new Error(end.why);
    expect(end.result.metrics).toMatchObject({ dispatches: 5, firstPassApproval: 0 });
    expect(s.prompts.fixer?.[1]).toContain("say why");
  }, 60_000);

  it("false positive: a loop that pushed nothing is a fail, never scored, never a pass", async () => {
    const s = hubDeps({
      fixer: [() => 'PARITY_RESULT: {"ok": true}'],
      reviewer: [() => approve],
      qa: [() => approve],
    });
    const end = await runHub(s.hub);
    if (end.kind !== "result") throw new Error(end.why);
    expect(scored).toEqual([]);
    expect(end.result.outcome).not.toBe("pass");
    expect(end.result.score).toBeNull();
    expect(end.result.reasons[0]).toMatch(/no commit/);
  }, 60_000);

  it("stops at the task's budget, over every dispatch of the loop", async () => {
    const s = hubDeps({ fixer: [fixer], reviewer: [() => approve], qa: [() => approve] });
    // The ledger prices 1000 in and 100 out; a budget under one dispatch's cost ends the loop after it.
    const end = await runHub(s.hub, { budgetUsd: 0.000001 });
    if (end.kind !== "result") throw new Error(end.why);
    expect(Object.keys(s.prompts)).toEqual(["fixer"]);
    expect(end.result.metrics.exit).toBe("budget");
    // As on the plugin side: what it pushed before the cap is its result, unreviewed.
    expect(scored).toHaveLength(1);
  }, 60_000);

  it("the task's time stops a preview that is still building, and what was pushed is scored", async () => {
    const s = hubDeps({ fixer: [fixer], reviewer: [() => approve], qa: [() => approve] });
    const pid = at("build.pid");
    const started = Date.now();
    const end = await runHub(
      s.hub,
      { serve: { build: `bun --version; echo $$ > ${pid}; sleep 60`, start: "node server.cjs" }, maxMinutes: 1 },
      { minuteMs: 15_000 }, // room for the fixer and the review on a loaded machine
    );
    if (end.kind !== "result") throw new Error(end.why);
    expect(existsSync(pid)).toBe(true); // the build had started, so the cap had something to stop
    expect(Date.now() - started).toBeLessThan(35_000);
    expect(end.result.metrics.exit).toBe("time");
    expect(scored).toHaveLength(1);
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
  }, 60_000);

  it("could not run without a golden: production's address comes from it", async () => {
    const end = await runHub(hubDeps({}).hub, { golden: undefined });
    expect(end).toMatchObject({ kind: "could-not-run", why: /golden not recorded/ });
  });
});

describe("firstPassApproval", () => {
  it("is not measured when no judge looked at any card", () => {
    mkdirSync(at("fp"), { recursive: true });
    writeFileSync(at("fp", "events.jsonl"), "");
    expect(firstPassApproval(at("fp"))).toBeUndefined();
  });
});
